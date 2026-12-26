// oxlint-disable effecttsgo/node-builtin-import -- Raw TCP control/stream sockets and os.tmpdir() PNG scratch files outside $HOME.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HostProcess from "@t3tools/shared/HostProcess";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const STREAM_COMMAND = "stream 80 h264 4000 bars";
const FRAME_HEADER_BYTES = 20;
const MAX_FRAME_PACKET_BYTES = 64 * 1024 * 1024;
const MAX_LINE_BUFFER_BYTES = 16 * 1024 * 1024;
const RETAINED_CHUNK_COPY_THRESHOLD = 64 * 1024;

export class ApksimControlError extends Schema.TaggedError<ApksimControlError>()(
  "ApksimControlError",
  {
    operation: Schema.String,
    reason: Schema.Literals([
      "connect_failed",
      "auth_failed",
      "command_failed",
      "timeout",
      "closed",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "connect_failed":
        return `apksim control ${this.operation} failed to connect.`;
      case "auth_failed":
        return `apksim control ${this.operation} failed authentication.`;
      case "command_failed":
        return `apksim control ${this.operation} failed.`;
      case "timeout":
        return `apksim control ${this.operation} timed out.`;
      case "closed":
        return `apksim control ${this.operation} connection closed.`;
    }
  }
}

export interface ApksimNode {
  readonly ref: string;
  readonly bounds: readonly [number, number, number, number];
  readonly tap: readonly [number, number];
  readonly clickable: boolean;
  readonly field: boolean;
  readonly password: boolean;
  readonly text: string;
  readonly hint: string;
  readonly desc: string;
  readonly id: string;
  readonly role: string;
}

export interface ApksimInfo {
  readonly width: number;
  readonly height: number;
  readonly density: number;
  readonly rotation: number;
  readonly activity: string | null;
  readonly packageName: string | null;
  readonly name: string | null;
}

export interface ApksimFrame {
  readonly width: number;
  readonly height: number;
  readonly deviceWidth: number;
  readonly deviceHeight: number;
  readonly presentMicros: bigint;
  readonly encodeMicros: number;
  readonly codec: "h264" | "jpeg";
  readonly isKey: boolean;
  readonly isStillPng: boolean;
  readonly payload: Uint8Array;
}

export interface ApksimControlSession {
  readonly command: (line: string, timeoutMs?: number) => Effect.Effect<string, ApksimControlError>;
  readonly info: () => Effect.Effect<ApksimInfo, ApksimControlError>;
  readonly nodes: () => Effect.Effect<ReadonlyArray<ApksimNode>, ApksimControlError>;
  readonly resolveRef: (ref: string) => ApksimNode | undefined;
  readonly screenshot: () => Effect.Effect<Uint8Array, ApksimControlError>;
  readonly subscribeFrames: (
    onFrame: (frame: ApksimFrame) => void,
    onClose: () => void,
  ) => Effect.Effect<
    { readonly requestKeyframe: () => void; readonly close: () => void },
    ApksimControlError
  >;
  readonly close: Effect.Effect<void>;
}

interface MutableParsedNode {
  bounds: readonly [number, number, number, number];
  tap: readonly [number, number];
  clickable: boolean;
  field: boolean;
  password: boolean;
  text: string;
  hint: string;
  desc: string;
  id: string;
  role: string;
}

const NODE_BOUNDS_RE = /^\[(-?\d+),(-?\d+),(-?\d+),(-?\d+)\](?:\s+(.*))?$/s;
const STREAM_OK_RE = /^ok stream (h264|jpeg)(?:\s|$)/;
const SIZE_REPLY_RE = /^(.+?)\s+(\d+)x(\d+)\s+dp(?:\s+@([0-9.]+))?\s+\((\d+)x(\d+)\s+px\)(?:;.*)?$/;

const nodeLabel = (node: Pick<ApksimNode, "text" | "desc" | "hint">): string =>
  node.text || node.desc || node.hint;

const normalizeApksimRef = (ref: string): string => {
  const trimmed = ref.trim();
  const withoutAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  const tildeIndex = withoutAt.indexOf("~");
  return tildeIndex >= 0 ? withoutAt.slice(0, tildeIndex) : withoutAt;
};

const splitNodeEntries = (raw: string): Array<string> => {
  const entries: Array<string> = [];
  let start = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ";") {
      const part = raw.slice(start, i).trim();
      if (part.length > 0) entries.push(part);
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail.length > 0) entries.push(tail);
  return entries;
};

const readQuotedValue = (input: string, start: number): { value: string; nextPos: number } => {
  let pos = start;
  let value = "";
  while (pos < input.length) {
    const ch = input[pos]!;
    pos += 1;
    if (ch === "\\" && pos < input.length) {
      const esc = input[pos]!;
      pos += 1;
      value += esc === "n" ? "\n" : esc === "r" ? "\r" : esc;
    } else if (ch === '"') {
      break;
    } else {
      value += ch;
    }
  }
  return { value, nextPos: pos };
};

export const parseApksimNodes = (raw: string): ReadonlyArray<Omit<ApksimNode, "ref">> => {
  const normalized = raw.replace(/\r?\n/g, " ");
  const parsed: Array<MutableParsedNode> = [];

  for (const entry of splitNodeEntries(normalized)) {
    const match = NODE_BOUNDS_RE.exec(entry);
    if (!match) continue;
    const left = Number(match[1]);
    const top = Number(match[2]);
    const right = Number(match[3]);
    const bottom = Number(match[4]);
    const rest = match[5] ?? "";
    const flags = new Set<string>();
    const attrs = new Map<string, string>();

    let pos = 0;
    while (pos < rest.length) {
      while (pos < rest.length && /\s/.test(rest[pos]!)) pos += 1;
      if (pos >= rest.length) break;
      const tokenStart = pos;
      while (pos < rest.length && !/\s/.test(rest[pos]!) && rest[pos] !== "=") pos += 1;
      const key = rest.slice(tokenStart, pos);
      if (pos < rest.length && rest[pos] === "=" && rest[pos + 1] === '"') {
        const quoted = readQuotedValue(rest, pos + 2);
        attrs.set(key, quoted.value);
        pos = quoted.nextPos;
      } else {
        while (pos < rest.length && !/\s/.test(rest[pos]!)) pos += 1;
        flags.add(rest.slice(tokenStart, pos));
      }
    }

    if (flags.has("offscreen")) continue;
    const password = flags.has("password-field");
    parsed.push({
      bounds: [left, top, right, bottom],
      tap: [Math.floor((left + right) / 2), Math.floor((top + bottom) / 2)],
      clickable: flags.has("clickable"),
      field: flags.has("field") || password,
      password,
      text: attrs.get("text") ?? "",
      hint: attrs.get("hint") ?? "",
      desc: attrs.get("desc") ?? "",
      id: attrs.get("id") ?? "",
      role: attrs.get("role") ?? "",
    });
  }

  const labelled = parsed.filter((node) => nodeLabel(node).length > 0);
  const dropped = new Set<number>();
  for (let i = 0; i < parsed.length; i += 1) {
    const wrapper = parsed[i]!;
    if (!(wrapper.clickable || wrapper.field) || nodeLabel(wrapper).length > 0) continue;
    const [left, top, right, bottom] = wrapper.bounds;
    const inside = labelled.filter(
      (child) =>
        child.bounds[0] >= left &&
        child.bounds[1] >= top &&
        child.bounds[2] <= right &&
        child.bounds[3] <= bottom,
    );
    if (inside.length === 1 && !inside[0]!.clickable) {
      const target = inside[0]!;
      target.clickable = true;
      target.field = target.field || wrapper.field;
      target.password = target.password || wrapper.password;
      target.tap = [Math.floor((left + right) / 2), Math.floor((top + bottom) / 2)];
      dropped.add(i);
    }
  }

  return parsed.filter((_, index) => !dropped.has(index));
};

export class ApksimNodeTree {
  private nodes: ReadonlyArray<ApksimNode> = [];
  private byRef: ReadonlyMap<string, ApksimNode> = new Map();
  private seq = 0;

  update(rawNodesOutput: string): {
    readonly nodes: ReadonlyArray<ApksimNode>;
    readonly byRef: ReadonlyMap<string, ApksimNode>;
  } {
    const previous = this.nodes;
    const parsed = parseApksimNodes(rawNodesOutput);
    const freeIndices: Array<number> = [];
    for (let i = 0; i < previous.length; i += 1) freeIndices.push(i);

    const assignedRefs: Array<string | undefined> = Array.from({ length: parsed.length });

    const takeFree = (predicate: (candidate: ApksimNode) => boolean): string | undefined => {
      for (let idx = 0; idx < freeIndices.length; idx += 1) {
        const prevIndex = freeIndices[idx]!;
        const candidate = previous[prevIndex]!;
        if (predicate(candidate)) {
          freeIndices.splice(idx, 1);
          return candidate.ref;
        }
      }
      return undefined;
    };

    for (let i = 0; i < parsed.length; i += 1) {
      const next = parsed[i]!;
      const label = nodeLabel(next);
      if (label.length === 0) continue;
      assignedRefs[i] = takeFree(
        (candidate) => nodeLabel(candidate) === label && candidate.field === next.field,
      );
    }

    for (let i = 0; i < parsed.length; i += 1) {
      if (assignedRefs[i] !== undefined) continue;
      const next = parsed[i]!;
      const nextHasLabel = nodeLabel(next).length > 0;
      assignedRefs[i] = takeFree(
        (candidate) =>
          candidate.bounds[0] === next.bounds[0] &&
          candidate.bounds[1] === next.bounds[1] &&
          candidate.field === next.field &&
          candidate.clickable === next.clickable &&
          (nodeLabel(candidate).length > 0 || !nextHasLabel),
      );
    }

    for (let i = 0; i < parsed.length; i += 1) {
      if (assignedRefs[i] !== undefined) continue;
      const next = parsed[i]!;
      if (nodeLabel(next).length > 0) continue;
      assignedRefs[i] = takeFree(
        (candidate) =>
          nodeLabel(candidate).length === 0 &&
          candidate.bounds[0] === next.bounds[0] &&
          candidate.bounds[1] === next.bounds[1] &&
          candidate.bounds[2] === next.bounds[2] &&
          candidate.bounds[3] === next.bounds[3],
      );
    }

    const nextNodes: Array<ApksimNode> = [];
    const nextByRef = new Map<string, ApksimNode>();
    for (let i = 0; i < parsed.length; i += 1) {
      let ref = assignedRefs[i];
      if (ref === undefined) {
        this.seq += 1;
        ref = `e${this.seq}`;
      }
      const node: ApksimNode = { ref, ...parsed[i]! };
      nextNodes.push(node);
      nextByRef.set(ref, node);
    }

    this.nodes = nextNodes;
    this.byRef = nextByRef;
    return { nodes: nextNodes, byRef: nextByRef };
  }

  get(ref: string): ApksimNode | undefined {
    return this.byRef.get(normalizeApksimRef(ref));
  }

  snapshot(): ReadonlyArray<ApksimNode> {
    return this.nodes;
  }
}

const normalizeOptionalField = (value: string | undefined): string | null => {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed === "none" ||
    trimmed === "(none)" ||
    trimmed === "null" ||
    trimmed === "-"
  ) {
    return null;
  }
  return trimmed;
};

const parseFiniteNumber = (value: string | undefined, fallback: number): number => {
  if (value === undefined || value.trim().length === 0) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const extractPackageFromActivity = (activity: string | null): string | null => {
  if (activity === null) return null;
  const slashIndex = activity.indexOf("/");
  return slashIndex > 0 ? activity.slice(0, slashIndex) : null;
};

export const parseApksimInfo = (raw: string, activityRaw?: string): ApksimInfo => {
  const sizeMatch = SIZE_REPLY_RE.exec(raw.trim());
  if (sizeMatch) {
    const name = normalizeOptionalField(sizeMatch[1]);
    const widthDp = Number(sizeMatch[2]);
    const heightDp = Number(sizeMatch[3]);
    // Device.describe() omits @density only when density is 2.0.
    const density = sizeMatch[4] !== undefined ? parseFiniteNumber(sizeMatch[4], 2) : 2;
    const width = Number(sizeMatch[5]);
    const height = Number(sizeMatch[6]);
    const rotation =
      width !== height && widthDp !== heightDp && width > height !== widthDp > heightDp ? 90 : 0;
    const activity = normalizeOptionalField(activityRaw);
    return {
      width,
      height,
      density,
      rotation,
      activity,
      packageName: extractPackageFromActivity(activity),
      name,
    };
  }

  const fields = new Map<string, string>();
  let pos = 0;
  while (pos < raw.length) {
    while (pos < raw.length && /\s/.test(raw[pos]!)) pos += 1;
    if (pos >= raw.length) break;
    const tokenStart = pos;
    while (pos < raw.length && !/\s/.test(raw[pos]!) && raw[pos] !== "=") pos += 1;
    if (pos >= raw.length || raw[pos] !== "=") {
      while (pos < raw.length && !/\s/.test(raw[pos]!)) pos += 1;
      continue;
    }
    const key = raw.slice(tokenStart, pos);
    pos += 1;
    if (raw[pos] === '"') {
      const quoted = readQuotedValue(raw, pos + 1);
      fields.set(key, quoted.value);
      pos = quoted.nextPos;
    } else {
      const valueStart = pos;
      while (pos < raw.length && !/\s/.test(raw[pos]!)) pos += 1;
      fields.set(key, raw.slice(valueStart, pos));
    }
  }

  const activity =
    activityRaw !== undefined
      ? normalizeOptionalField(activityRaw)
      : normalizeOptionalField(fields.get("activity"));
  const packageName =
    normalizeOptionalField(fields.get("package")) ??
    normalizeOptionalField(fields.get("packageName")) ??
    extractPackageFromActivity(activity);

  return {
    width: parseFiniteNumber(fields.get("width"), 0),
    height: parseFiniteNumber(fields.get("height"), 0),
    density: parseFiniteNumber(fields.get("density"), 1),
    rotation: parseFiniteNumber(fields.get("rotation"), 0),
    activity,
    packageName,
    name: normalizeOptionalField(fields.get("name")),
  };
};

const copyPayload = (bytes: Uint8Array, start: number, end: number): Uint8Array => {
  const out = new Uint8Array(end - start);
  out.set(bytes.subarray(start, end));
  return out;
};

export class ApksimFrameDemuxer {
  private readonly codec: "h264" | "jpeg";
  private chunks: Array<Uint8Array> = [];
  private headOffset = 0;
  private bufferedBytes = 0;

  constructor(codec: "h264" | "jpeg") {
    this.codec = codec;
  }

  push(chunk: Uint8Array): ReadonlyArray<ApksimFrame> {
    if (chunk.byteLength === 0) return [];
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.byteLength;

    const frames: Array<ApksimFrame> = [];
    while (this.bufferedBytes >= 4) {
      const totalLen = this.peekUint32BE();
      if (totalLen < FRAME_HEADER_BYTES || totalLen > MAX_FRAME_PACKET_BYTES) {
        this.reset();
        throw new RangeError(`Invalid apksim frame packet length: ${totalLen}`);
      }
      const packetSize = 4 + totalLen;
      if (this.bufferedBytes < packetSize) break;

      const { bytes, offset } = this.consumePacket(packetSize);
      const view = new DataView(bytes.buffer, bytes.byteOffset + offset, packetSize);
      const rawW = view.getUint32(4, false);
      const rawH = view.getUint32(8, false);
      const presentMicros = view.getBigUint64(12, false);
      const encodeMicros = view.getUint32(20, false);

      const width = rawW & 0xffff;
      const highW = rawW >>> 16;
      const deviceWidth = highW !== 0 ? highW : rawW;

      const height = rawH & 0xffff;
      const highH = rawH >>> 16;
      const deviceHeight = highH !== 0 ? highH : rawH;

      const dataStart = offset + 24;
      const dataEnd = offset + packetSize;

      if (this.codec === "h264") {
        if (dataEnd <= dataStart) continue;
        const flag = bytes[dataStart]!;
        frames.push({
          width,
          height,
          deviceWidth,
          deviceHeight,
          presentMicros,
          encodeMicros,
          codec: "h264",
          isKey: flag === 1,
          isStillPng: flag === 2,
          payload: copyPayload(bytes, dataStart + 1, dataEnd),
        });
      } else {
        frames.push({
          width,
          height,
          deviceWidth,
          deviceHeight,
          presentMicros,
          encodeMicros,
          codec: "jpeg",
          isKey: true,
          isStillPng: false,
          payload: copyPayload(bytes, dataStart, dataEnd),
        });
      }
    }

    return frames;
  }

  reset(): void {
    this.chunks = [];
    this.headOffset = 0;
    this.bufferedBytes = 0;
  }

  private peekUint32BE(): number {
    let remaining = 4;
    let chunkIndex = 0;
    let offset = this.headOffset;
    let value = 0;
    while (remaining > 0) {
      const current = this.chunks[chunkIndex]!;
      const take = Math.min(remaining, current.byteLength - offset);
      for (let i = 0; i < take; i += 1) {
        value = value * 256 + current[offset + i]!;
      }
      remaining -= take;
      chunkIndex += 1;
      offset = 0;
    }
    return value;
  }

  private consumePacket(packetSize: number): {
    readonly bytes: Uint8Array;
    readonly offset: number;
  } {
    const first = this.chunks[0]!;
    if (first.byteLength - this.headOffset >= packetSize) {
      const offset = this.headOffset;
      this.headOffset += packetSize;
      this.bufferedBytes -= packetSize;
      if (this.headOffset === first.byteLength) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      return { bytes: first, offset };
    }

    const assembled = new Uint8Array(packetSize);
    let written = 0;
    while (written < packetSize) {
      const current = this.chunks[0]!;
      const available = current.byteLength - this.headOffset;
      const take = Math.min(packetSize - written, available);
      assembled.set(current.subarray(this.headOffset, this.headOffset + take), written);
      written += take;
      this.headOffset += take;
      this.bufferedBytes -= take;
      if (this.headOffset === current.byteLength) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return { bytes: assembled, offset: 0 };
  }
}

const decodeUtf8Line = (bytes: Buffer): string => {
  const end =
    bytes.length > 0 && bytes[bytes.length - 1] === 0x0d ? bytes.length - 1 : bytes.length;
  return bytes.subarray(0, end).toString("utf8");
};

const commandOperation = (line: string): string => {
  const verb = line.trim().split(/\s+/, 1)[0];
  return verb && verb.length > 0 ? verb.slice(0, 64) : "command";
};

const isControlFailureReply = (reply: string): boolean =>
  reply.startsWith("error:") ||
  reply.startsWith("unknown command:") ||
  reply.startsWith("unknown key:") ||
  reply.startsWith("usage:");

const isInsideDirectory = (
  candidate: string,
  parent: string,
  platform: NodeJS.Platform,
): boolean => {
  const resolvedCandidate = NodePath.resolve(candidate);
  const resolvedParent = NodePath.resolve(parent);
  if (platform === "darwin") {
    const lowerCandidate = resolvedCandidate.toLowerCase();
    const lowerParent = resolvedParent.toLowerCase();
    return (
      lowerCandidate === lowerParent || lowerCandidate.startsWith(`${lowerParent}${NodePath.sep}`)
    );
  }
  return (
    resolvedCandidate === resolvedParent ||
    resolvedCandidate.startsWith(`${resolvedParent}${NodePath.sep}`)
  );
};

const resolveScreenshotTempDir = (platform: NodeJS.Platform): string | null => {
  const homeDir = NodeOS.homedir();
  const isUsable = (dir: string): boolean => {
    const resolved = NodePath.resolve(dir);
    return (
      resolved.length > 0 &&
      !/\s/.test(resolved) &&
      (homeDir.length === 0 || !isInsideDirectory(resolved, homeDir, platform))
    );
  };

  // apksim tokenizes `shot <path>` on whitespace and macOS sandbox denies writes under $HOME.
  const osTmp = NodeOS.tmpdir();
  if (isUsable(osTmp)) return NodePath.resolve(osTmp);
  if (platform !== "win32" && isUsable("/tmp")) return "/tmp";
  return null;
};

class SocketLineBuffer {
  private readonly socket: NodeNet.Socket;
  private lineChunks: Array<Buffer> = [];
  private lineBytes = 0;
  private closed = false;
  private closeCause: unknown = undefined;
  private waiter: {
    readonly resolve: (line: string) => void;
    readonly reject: (cause: unknown) => void;
  } | null = null;
  private binaryHandler: ((chunk: Uint8Array) => void) | null = null;
  private onBinaryClose: (() => void) | null = null;

  constructor(socket: NodeNet.Socket) {
    this.socket = socket;
    socket.on("data", this.handleData);
    socket.once("end", this.handleClose);
    socket.once("close", this.handleClose);
    socket.on("error", this.handleError);
  }

  isClosed(): boolean {
    return this.closed || this.socket.destroyed;
  }

  readLine(operation: string): Effect.Effect<string, ApksimControlError> {
    return Effect.callback<string, ApksimControlError>((resume) => {
      const existing = this.shiftLine();
      if (existing !== null) {
        resume(Effect.succeed(existing));
        return;
      }
      if (this.closed) {
        resume(
          Effect.fail(
            new ApksimControlError({
              operation,
              reason: "closed",
              ...(this.closeCause === undefined ? {} : { cause: this.closeCause }),
            }),
          ),
        );
        return;
      }
      this.waiter = {
        resolve: (line) => resume(Effect.succeed(line)),
        reject: (cause) =>
          resume(
            Effect.fail(
              new ApksimControlError({
                operation,
                reason: "closed",
                ...(cause === undefined ? {} : { cause }),
              }),
            ),
          ),
      };
      return Effect.sync(() => {
        this.waiter = null;
      });
    });
  }

  switchToBinary(
    onChunk: (chunk: Uint8Array) => void,
    onClose: () => void,
  ): { readonly leftover: Uint8Array; readonly alreadyClosed: boolean } {
    let leftover: Uint8Array;
    if (this.lineChunks.length === 0) {
      leftover = new Uint8Array(0);
    } else if (this.lineChunks.length === 1) {
      const only = this.lineChunks[0]!;
      leftover = new Uint8Array(only.buffer, only.byteOffset, only.byteLength);
    } else {
      const merged = Buffer.concat(this.lineChunks, this.lineBytes);
      leftover = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
    }
    this.lineChunks = [];
    this.lineBytes = 0;
    const alreadyClosed = this.closed;
    this.binaryHandler = alreadyClosed ? null : onChunk;
    this.onBinaryClose = alreadyClosed ? null : onClose;
    return { leftover, alreadyClosed };
  }

  private shiftLine(): string | null {
    for (let i = 0; i < this.lineChunks.length; i += 1) {
      const chunk = this.lineChunks[i]!;
      const nl = chunk.indexOf(0x0a);
      if (nl < 0) continue;

      let line: string;
      let consumed: number;
      if (i === 0) {
        line = decodeUtf8Line(chunk.subarray(0, nl));
        consumed = nl + 1;
      } else {
        const parts: Array<Buffer> = this.lineChunks.slice(0, i);
        let prefixBytes = 0;
        for (const part of parts) prefixBytes += part.length;
        if (nl > 0) parts.push(chunk.subarray(0, nl));
        line = decodeUtf8Line(Buffer.concat(parts, prefixBytes + nl));
        consumed = prefixBytes + nl + 1;
      }

      const tailLength = chunk.length - (nl + 1);
      if (tailLength === 0) {
        this.lineChunks.splice(0, i + 1);
      } else {
        const tail = chunk.subarray(nl + 1);
        // Copy small tails out of large chunks so the completed line buffer can be collected.
        const retained =
          chunk.length > RETAINED_CHUNK_COPY_THRESHOLD && tailLength * 4 < chunk.length
            ? Buffer.from(tail)
            : tail;
        this.lineChunks.splice(0, i + 1, retained);
      }
      this.lineBytes -= consumed;
      return line;
    }
    return null;
  }

  private readonly handleData = (chunk: Buffer) => {
    if (this.binaryHandler !== null) {
      this.binaryHandler(chunk);
      return;
    }
    if (this.lineBytes + chunk.length > MAX_LINE_BUFFER_BYTES) {
      if (this.closeCause === undefined) {
        this.closeCause = new RangeError(
          `apksim control line exceeded ${MAX_LINE_BUFFER_BYTES} bytes`,
        );
      }
      this.markClosed();
      if (!this.socket.destroyed) this.socket.destroy();
      return;
    }
    if (chunk.length > 0) {
      this.lineChunks.push(chunk);
      this.lineBytes += chunk.length;
    }
    if (this.waiter !== null) {
      const line = this.shiftLine();
      if (line !== null) {
        const waiter = this.waiter;
        this.waiter = null;
        waiter.resolve(line);
      }
    }
  };

  private readonly handleError = (cause: Error) => {
    if (this.closeCause === undefined) this.closeCause = cause;
    this.markClosed();
    if (!this.socket.destroyed) this.socket.destroy();
  };

  private readonly handleClose = () => {
    this.markClosed();
  };

  private markClosed() {
    if (this.closed) return;
    this.closed = true;
    this.lineChunks = [];
    this.lineBytes = 0;
    this.binaryHandler = null;
    this.socket.off("data", this.handleData);
    this.socket.off("end", this.handleClose);
    this.socket.off("close", this.handleClose);
    if (this.waiter !== null) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.reject(this.closeCause);
    }
    if (this.onBinaryClose !== null) {
      const cb = this.onBinaryClose;
      this.onBinaryClose = null;
      cb();
    }
  }
}

interface ConnectedSocket {
  readonly socket: NodeNet.Socket;
  readonly reader: SocketLineBuffer;
}

const connectTcpSocket = (
  host: string,
  port: number,
  operation: string,
  timeoutMs: number,
): Effect.Effect<ConnectedSocket, ApksimControlError> =>
  Effect.callback<ConnectedSocket, ApksimControlError>((resume) => {
    let settled = false;
    const socket = NodeNet.createConnection({ host, port });
    socket.setNoDelay(true);
    const onConnect = () => {
      if (settled) return;
      settled = true;
      socket.off("error", onError);
      socket.off("close", onClose);
      // Attach SocketLineBuffer immediately so no data or error event is missed after connect.
      const reader = new SocketLineBuffer(socket);
      resume(Effect.succeed({ socket, reader }));
    };
    const onError = (cause: Error) => {
      if (settled) return;
      settled = true;
      socket.off("connect", onConnect);
      socket.off("close", onClose);
      socket.destroy();
      resume(Effect.fail(new ApksimControlError({ operation, reason: "connect_failed", cause })));
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      socket.off("connect", onConnect);
      socket.off("error", onError);
      resume(Effect.fail(new ApksimControlError({ operation, reason: "connect_failed" })));
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        socket.off("connect", onConnect);
        socket.off("error", onError);
        socket.off("close", onClose);
        socket.on("error", () => {});
        socket.destroy();
      }
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMs),
      orElse: () => Effect.fail(new ApksimControlError({ operation, reason: "timeout" })),
    }),
  );

const writeLine = (
  socket: NodeNet.Socket,
  operation: string,
  line: string,
): Effect.Effect<void, ApksimControlError> =>
  Effect.callback<void, ApksimControlError>((resume) => {
    if (socket.destroyed || !socket.writable) {
      resume(Effect.fail(new ApksimControlError({ operation, reason: "closed" })));
      return;
    }
    socket.write(`${line}\n`, "utf8", (error) => {
      if (error) {
        resume(Effect.fail(new ApksimControlError({ operation, reason: "closed", cause: error })));
      } else {
        resume(Effect.void);
      }
    });
  });

const sendLineAndReadReply = Effect.fn("ApksimControlClient.exchange")(function* (
  connection: ConnectedSocket,
  operation: string,
  line: string,
  timeoutMs: number,
) {
  if (connection.reader.isClosed()) {
    return yield* new ApksimControlError({ operation, reason: "closed" });
  }
  let completed = false;
  return yield* Effect.gen(function* () {
    yield* writeLine(connection.socket, operation, line);
    const reply = yield* connection.reader.readLine(operation);
    completed = true;
    return reply;
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMs),
      orElse: () => Effect.fail(new ApksimControlError({ operation, reason: "timeout" })),
    }),
    Effect.ensuring(
      Effect.sync(() => {
        // Destroy a socket after timeout or interruption so a late reply never shifts the next command.
        if (!completed && !connection.socket.destroyed) {
          connection.socket.destroy();
        }
      }),
    ),
  );
});

const authenticateSocket = Effect.fn("ApksimControlClient.authenticate")(function* (
  connection: ConnectedSocket,
  token: string,
) {
  if (/[\r\n]/.test(token)) {
    connection.socket.destroy();
    return yield* new ApksimControlError({ operation: "auth", reason: "auth_failed" });
  }
  const reply = yield* sendLineAndReadReply(
    connection,
    "auth",
    `auth ${token}`,
    DEFAULT_AUTH_TIMEOUT_MS,
  );
  if (reply !== "ok") {
    connection.socket.destroy();
    return yield* new ApksimControlError({
      operation: "auth",
      reason: "auth_failed",
      cause: reply,
    });
  }
});

export const connectApksimControl = Effect.fn("ApksimControlClient.connect")(function* (options: {
  readonly host?: string;
  readonly port: number;
  readonly token?: string;
}): Effect.fn.Return<ApksimControlSession, ApksimControlError> {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port;
  const token = options.token;
  const platform = yield* HostProcess.Platform;

  const connection = yield* connectTcpSocket(host, port, "connect", DEFAULT_CONNECT_TIMEOUT_MS);
  let connected = false;
  return yield* Effect.gen(function* () {
    if (token !== undefined && token.length > 0) {
      yield* authenticateSocket(connection, token);
    }

    const mutex = yield* Semaphore.make(1);
    const tree = new ApksimNodeTree();
    const activeStreams = new Set<() => void>();
    let sessionClosed = false;

    const command = Effect.fn("ApksimControlClient.command")(function* (
      line: string,
      timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
    ): Effect.fn.Return<string, ApksimControlError> {
      const operation = commandOperation(line);
      if (line.trim().length === 0 || /[\r\n]/.test(line)) {
        return yield* new ApksimControlError({ operation, reason: "command_failed" });
      }
      return yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          if (sessionClosed || connection.reader.isClosed()) {
            return yield* new ApksimControlError({ operation, reason: "closed" });
          }
          const reply = yield* sendLineAndReadReply(connection, operation, line, timeoutMs);
          if (isControlFailureReply(reply)) {
            return yield* new ApksimControlError({
              operation,
              reason: "command_failed",
              cause: reply,
            });
          }
          return reply;
        }),
      );
    });

    const info = Effect.fn("ApksimControlClient.info")(function* (): Effect.fn.Return<
      ApksimInfo,
      ApksimControlError
    > {
      const sizeRaw = yield* command("size");
      const activityRaw = yield* command("activity").pipe(
        Effect.catchIf(
          (error) => error.reason === "command_failed",
          () => Effect.succeed("none"),
        ),
      );
      return parseApksimInfo(sizeRaw, activityRaw);
    });

    const nodes = Effect.fn("ApksimControlClient.nodes")(function* (): Effect.fn.Return<
      ReadonlyArray<ApksimNode>,
      ApksimControlError
    > {
      const raw = yield* command("nodes");
      return tree.update(raw).nodes;
    });

    const screenshot = Effect.fn("ApksimControlClient.screenshot")(function* (): Effect.fn.Return<
      Uint8Array,
      ApksimControlError
    > {
      const tempDir = resolveScreenshotTempDir(platform);
      if (tempDir === null) {
        return yield* new ApksimControlError({
          operation: "screenshot",
          reason: "command_failed",
          cause: "No whitespace-free temporary directory outside $HOME is available for apksim.",
        });
      }
      const tmpPath = NodePath.join(
        tempDir,
        `t3-apksim-shot-${NodeCrypto.randomBytes(16).toString("hex")}.png`,
      );
      return yield* Effect.gen(function* () {
        const reply = yield* command(`shot ${tmpPath}`);
        if (reply.trim() !== "ok") {
          return yield* new ApksimControlError({
            operation: "screenshot",
            reason: "command_failed",
            cause: reply,
          });
        }
        const buffer = yield* Effect.tryPromise({
          try: () => NodeFSP.readFile(tmpPath),
          catch: (cause) =>
            new ApksimControlError({
              operation: "screenshot",
              reason: "command_failed",
              cause,
            }),
        });
        return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      }).pipe(
        Effect.ensuring(Effect.promise(() => NodeFSP.rm(tmpPath, { force: true }).catch(() => {}))),
      );
    });

    const subscribeFrames = Effect.fn("ApksimControlClient.subscribeFrames")(function* (
      onFrame: (frame: ApksimFrame) => void,
      onClose: () => void,
    ): Effect.fn.Return<
      { readonly requestKeyframe: () => void; readonly close: () => void },
      ApksimControlError
    > {
      if (sessionClosed) {
        return yield* new ApksimControlError({ operation: "stream", reason: "closed" });
      }

      const streamConn = yield* connectTcpSocket(host, port, "stream", DEFAULT_CONNECT_TIMEOUT_MS);
      const abortHandshake = () => {
        if (!streamConn.socket.destroyed) streamConn.socket.destroy();
      };
      activeStreams.add(abortHandshake);
      let handshakeCompleted = false;
      return yield* Effect.gen(function* () {
        if (sessionClosed) {
          return yield* new ApksimControlError({ operation: "stream", reason: "closed" });
        }
        if (token !== undefined && token.length > 0) {
          yield* authenticateSocket(streamConn, token);
        }

        const header = yield* sendLineAndReadReply(
          streamConn,
          "stream",
          STREAM_COMMAND,
          DEFAULT_COMMAND_TIMEOUT_MS,
        );
        const codecMatch = STREAM_OK_RE.exec(header.trim());
        if (!codecMatch) {
          return yield* new ApksimControlError({
            operation: "stream",
            reason: "command_failed",
            cause: header,
          });
        }
        if (sessionClosed) {
          return yield* new ApksimControlError({ operation: "stream", reason: "closed" });
        }

        const codec = codecMatch[1] as "h264" | "jpeg";
        const demuxer = new ApksimFrameDemuxer(codec);
        let streamClosed = false;

        const notifyClose = () => {
          if (streamClosed) return;
          streamClosed = true;
          demuxer.reset();
          activeStreams.delete(closeStream);
          onClose();
        };

        const closeStream = () => {
          if (!streamConn.socket.destroyed) streamConn.socket.destroy();
          notifyClose();
        };

        const handleChunk = (chunk: Uint8Array) => {
          if (streamClosed || chunk.byteLength === 0) return;
          let frames: ReadonlyArray<ApksimFrame>;
          try {
            frames = demuxer.push(chunk);
          } catch {
            closeStream();
            return;
          }
          for (const frame of frames) {
            if (streamClosed) return;
            onFrame(frame);
          }
        };

        let queuedInitial: Array<Uint8Array> | null = null;
        let pendingClose = false;
        const { leftover, alreadyClosed } = streamConn.reader.switchToBinary(
          (chunk) => {
            if (queuedInitial !== null) {
              queuedInitial.push(chunk);
              return;
            }
            handleChunk(chunk);
          },
          () => {
            if (queuedInitial !== null) {
              pendingClose = true;
              return;
            }
            notifyClose();
          },
        );

        if (leftover.byteLength > 0) {
          queuedInitial = [leftover];
        }
        if (alreadyClosed) {
          pendingClose = true;
        }

        activeStreams.delete(abortHandshake);
        activeStreams.add(closeStream);
        handshakeCompleted = true;

        if (queuedInitial !== null || pendingClose) {
          // Defer bytes bundled with the stream header until after the caller receives the handle.
          queueMicrotask(() => {
            if (queuedInitial !== null) {
              const pendingChunks = queuedInitial;
              queuedInitial = null;
              for (const chunk of pendingChunks) {
                handleChunk(chunk);
              }
            }
            if (pendingClose) {
              notifyClose();
            }
          });
        }

        return {
          requestKeyframe: () => {
            if (streamClosed || streamConn.socket.destroyed || !streamConn.socket.writable) return;
            streamConn.socket.write("key\n");
          },
          close: closeStream,
        };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (!handshakeCompleted) {
              activeStreams.delete(abortHandshake);
              if (!streamConn.socket.destroyed) {
                streamConn.socket.destroy();
              }
            }
          }),
        ),
      );
    });

    const close = Effect.sync(() => {
      if (sessionClosed) return;
      sessionClosed = true;
      if (!connection.socket.destroyed) {
        connection.socket.destroy();
      }
      for (const closeStream of Array.from(activeStreams)) {
        closeStream();
      }
      activeStreams.clear();
    });

    connected = true;
    return {
      command,
      info,
      nodes,
      resolveRef: (ref: string) => tree.get(ref),
      screenshot,
      subscribeFrames,
      close,
    };
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        if (!connected && !connection.socket.destroyed) {
          connection.socket.destroy();
        }
      }),
    ),
  );
});
