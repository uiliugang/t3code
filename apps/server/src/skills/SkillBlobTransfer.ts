import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import {
  NonNegativeInt,
  PositiveInt,
  SKILL_BLOB_CHUNK_BYTES,
  SKILL_BLOB_MAX_BYTES,
  SKILL_BLOB_MAX_FILES,
  type SkillBlobChunk,
  SkillDigest,
  SkillId,
  SkillManagerError,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as SkillManager from "./SkillManager.ts";
import * as SkillPackages from "./SkillPackages.ts";

const gzipAsync = NodeUtil.promisify(NodeZlib.gzip);
const gunzipAsync = NodeUtil.promisify(NodeZlib.gunzip);

const ARCHIVE_MAGIC = new Uint8Array([0x54, 0x33, 0x53, 0x42]); // "T3SB"
const ARCHIVE_VERSION = 1;
const ARCHIVE_PREAMBLE_BYTES = 9; // 4 magic + 1 version + 4 uint32 BE header length
const ARCHIVE_HEADER_MAX_BYTES = 512 * 1024;
const ARCHIVE_MAX_UNCOMPRESSED_BYTES =
  ARCHIVE_PREAMBLE_BYTES + ARCHIVE_HEADER_MAX_BYTES + SKILL_BLOB_MAX_BYTES;
const CHUNK_TRANSFER_TTL_MS = 10 * 60 * 1000;
const ENCODED_BLOB_CACHE_MAX_ENTRIES = 2;
const ENCODED_BLOB_CACHE_TTL_MS = 60 * 1000;
const MAX_CHUNKS_PER_TRANSFER = Math.ceil(SKILL_BLOB_MAX_BYTES / SKILL_BLOB_CHUNK_BYTES);
const SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const isSkillManagerError = Schema.is(SkillManagerError);

const SkillBlobArchiveHeaderFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  mode: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o777 })),
  size: NonNegativeInt,
  sha256: TrimmedNonEmptyString,
});

const SkillBlobArchiveHeader = Schema.Struct({
  version: Schema.Literal(ARCHIVE_VERSION),
  skillId: SkillId,
  digest: SkillDigest,
  files: Schema.Array(SkillBlobArchiveHeaderFile).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(SKILL_BLOB_MAX_FILES),
  ),
});

const archiveHeaderCodec = Schema.fromJsonString(SkillBlobArchiveHeader);
const encodeArchiveHeader = Schema.encodeEffect(archiveHeaderCodec);
const decodeArchiveHeader = Schema.decodeUnknownEffect(archiveHeaderCodec);

const ChunkTransferMeta = Schema.Struct({
  transferId: TrimmedNonEmptyString,
  skillId: SkillId,
  digest: SkillDigest,
  totalChunks: PositiveInt,
  totalBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SKILL_BLOB_MAX_BYTES })),
  createdAtMs: NonNegativeInt,
  updatedAtMs: NonNegativeInt,
  receivedChunks: Schema.Record(Schema.String, NonNegativeInt),
});
type ChunkTransferMeta = typeof ChunkTransferMeta.Type;

const chunkMetaCodec = Schema.fromJsonString(ChunkTransferMeta);
const encodeChunkMeta = Schema.encodeEffect(chunkMetaCodec);
const decodeChunkMeta = Schema.decodeUnknownEffect(chunkMetaCodec);

export type WriteBlobChunkResult =
  | {
      readonly completed: false;
      readonly receivedChunks: number;
      readonly totalChunks: number;
    }
  | {
      readonly completed: true;
      readonly receivedChunks: number;
      readonly totalChunks: number;
      readonly importResult: SkillManager.ImportVersionArchiveResult;
    };

const invalidPackage = (operation: string, diagnostics?: string, cause?: unknown) =>
  new SkillManagerError({
    operation,
    reason: "invalid-package",
    ...(diagnostics !== undefined ? { diagnostics } : {}),
    ...(cause !== undefined ? { cause } : {}),
  });

const mapIoError =
  (operation: string) =>
  (cause: unknown): SkillManagerError =>
    isSkillManagerError(cause) ? cause : new SkillManagerError({ operation, reason: "io", cause });

export class SkillBlobTransfer extends Context.Service<
  SkillBlobTransfer,
  {
    readonly encodeBlob: (input: {
      readonly skillId: SkillId;
      readonly digest: SkillDigest;
    }) => Effect.Effect<Uint8Array, SkillManagerError>;
    readonly decodeBlob: (input: {
      readonly skillId: SkillId;
      readonly digest: SkillDigest;
      readonly bytes: Uint8Array;
    }) => Effect.Effect<SkillManager.ImportVersionArchiveInput, SkillManagerError>;
    readonly importBlob: (input: {
      readonly skillId: SkillId;
      readonly digest: SkillDigest;
      readonly bytes: Uint8Array;
    }) => Effect.Effect<SkillManager.ImportVersionArchiveResult, SkillManagerError>;
    readonly readBlobChunk: (input: {
      readonly skillId: SkillId;
      readonly digest: SkillDigest;
      readonly chunkIndex: number;
    }) => Effect.Effect<SkillBlobChunk, SkillManagerError>;
    readonly writeBlobChunk: (input: {
      readonly transferId: string;
      readonly chunk: SkillBlobChunk;
      readonly ttlMs?: number | undefined;
    }) => Effect.Effect<WriteBlobChunkResult, SkillManagerError>;
    readonly abortBlobTransfer: (transferId: string) => Effect.Effect<void, SkillManagerError>;
    readonly cleanupExpiredTransfers: (ttlMs?: number) => Effect.Effect<number, SkillManagerError>;
  }
>()("t3/skills/SkillBlobTransfer") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const digester = yield* Digest.Digest;
  const skillManager = yield* SkillManager.SkillManager;
  const chunkLock = Semaphore.makeUnsafe(1);
  // Keep chunk staging outside `skills/staging` so SkillStorageGc never races active chunk transfers.
  const chunksRoot = path.join(config.stateDir, "skills", "chunk-staging");
  const encodedBlobCache = new Map<
    string,
    { readonly bytes: Uint8Array; readonly expiresAtMs: number }
  >();

  const getCachedEncodedBlob = (key: string, nowMs: number): Uint8Array | undefined => {
    const entry = encodedBlobCache.get(key);
    if (entry === undefined) return undefined;
    if (nowMs >= entry.expiresAtMs) {
      encodedBlobCache.delete(key);
      return undefined;
    }
    encodedBlobCache.delete(key);
    encodedBlobCache.set(key, entry);
    return entry.bytes;
  };

  const putCachedEncodedBlob = (key: string, bytes: Uint8Array, nowMs: number) => {
    for (const [entryKey, entry] of encodedBlobCache) {
      if (nowMs >= entry.expiresAtMs) {
        encodedBlobCache.delete(entryKey);
      }
    }
    encodedBlobCache.delete(key);
    while (encodedBlobCache.size >= ENCODED_BLOB_CACHE_MAX_ENTRIES) {
      const oldestKey = encodedBlobCache.keys().next().value;
      if (oldestKey === undefined) break;
      encodedBlobCache.delete(oldestKey);
    }
    encodedBlobCache.set(key, {
      bytes,
      expiresAtMs: nowMs + ENCODED_BLOB_CACHE_TTL_MS,
    });
  };

  const transferDir = (transferId: string) => path.join(chunksRoot, transferId);
  const transferMetaPath = (transferId: string) => path.join(transferDir(transferId), "meta.json");
  const transferChunkPath = (transferId: string, index: number) =>
    path.join(transferDir(transferId), `chunk-${index}.bin`);

  const encodeBlob = Effect.fn("SkillBlobTransfer.encodeBlob")(
    function* (input: { readonly skillId: SkillId; readonly digest: SkillDigest }) {
      const cacheKey = `${input.skillId}\0${input.digest}`;
      const nowMs = yield* Clock.currentTimeMillis;
      const cached = getCachedEncodedBlob(cacheKey, nowMs);
      if (cached !== undefined) {
        return cached;
      }
      const archive = yield* skillManager.exportVersionArchive(input);
      if (archive.files.length === 0 || archive.files.length > SKILL_BLOB_MAX_FILES) {
        return yield* invalidPackage("encodeBlob", "Skill archive file count is out of bounds.");
      }

      const decodedFiles: Array<{
        readonly path: string;
        readonly mode: number;
        readonly sha256: string;
        readonly bytes: Uint8Array;
      }> = [];
      let totalFileBytes = 0;
      for (const file of archive.files) {
        const problem = SkillPackages.validateRelativeSkillPath(file.path, {
          forbidReserved: true,
        });
        if (problem !== null) {
          return yield* invalidPackage("encodeBlob", problem);
        }
        const bytes = yield* Effect.fromResult(Base64.decode(file.contentsBase64)).pipe(
          Effect.mapError((cause) => invalidPackage("encodeBlob", "Invalid file encoding.", cause)),
        );
        totalFileBytes += bytes.byteLength;
        if (totalFileBytes > SKILL_BLOB_MAX_BYTES) {
          return yield* invalidPackage("encodeBlob", "Skill archive exceeds maximum byte limit.");
        }
        decodedFiles.push({
          path: file.path,
          mode: file.mode & 0o777,
          sha256: file.sha256,
          bytes,
        });
      }

      const headerJson = yield* encodeArchiveHeader({
        version: ARCHIVE_VERSION,
        skillId: archive.skillId,
        digest: archive.digest,
        files: decodedFiles.map((file) => ({
          path: file.path,
          mode: file.mode,
          size: file.bytes.byteLength,
          sha256: file.sha256,
        })),
      }).pipe(
        Effect.mapError((cause) =>
          invalidPackage("encodeBlob", "Failed to encode skill archive header.", cause),
        ),
      );
      const headerBytes = textEncoder.encode(headerJson);
      if (headerBytes.byteLength === 0 || headerBytes.byteLength > ARCHIVE_HEADER_MAX_BYTES) {
        return yield* invalidPackage("encodeBlob", "Skill archive header exceeds maximum size.");
      }

      const framed = new Uint8Array(
        ARCHIVE_PREAMBLE_BYTES + headerBytes.byteLength + totalFileBytes,
      );
      framed.set(ARCHIVE_MAGIC, 0);
      framed[4] = ARCHIVE_VERSION;
      new DataView(framed.buffer, framed.byteOffset, framed.byteLength).setUint32(
        5,
        headerBytes.byteLength,
        false,
      );
      framed.set(headerBytes, ARCHIVE_PREAMBLE_BYTES);
      let offset = ARCHIVE_PREAMBLE_BYTES + headerBytes.byteLength;
      for (const file of decodedFiles) {
        framed.set(file.bytes, offset);
        offset += file.bytes.byteLength;
      }

      const compressed = yield* Effect.tryPromise({
        try: () => gzipAsync(framed),
        catch: (cause) => invalidPackage("encodeBlob", "Failed to compress skill archive.", cause),
      });
      if (compressed.byteLength === 0 || compressed.byteLength > SKILL_BLOB_MAX_BYTES) {
        return yield* invalidPackage(
          "encodeBlob",
          "Compressed skill archive exceeds maximum byte limit.",
        );
      }
      const encoded = new Uint8Array(
        compressed.buffer,
        compressed.byteOffset,
        compressed.byteLength,
      );
      putCachedEncodedBlob(cacheKey, encoded, yield* Clock.currentTimeMillis);
      return encoded;
    },
    Effect.mapError(mapIoError("encodeBlob")),
  );

  const decodeBlob = Effect.fn("SkillBlobTransfer.decodeBlob")(
    function* (input: {
      readonly skillId: SkillId;
      readonly digest: SkillDigest;
      readonly bytes: Uint8Array;
    }) {
      if (
        !SAFE_SEGMENT_PATTERN.test(input.skillId) ||
        !SAFE_SEGMENT_PATTERN.test(input.digest) ||
        input.bytes.byteLength === 0 ||
        input.bytes.byteLength > SKILL_BLOB_MAX_BYTES
      ) {
        return yield* invalidPackage("decodeBlob", "Skill blob envelope is invalid or oversized.");
      }

      // Bound decompressed output explicitly to defeat gzip bombs before parsing.
      const rawBuffer = yield* Effect.tryPromise({
        try: () =>
          gunzipAsync(input.bytes, {
            maxOutputLength: ARCHIVE_MAX_UNCOMPRESSED_BYTES,
          }),
        catch: (cause) =>
          invalidPackage("decodeBlob", "Failed to decompress bounded skill archive.", cause),
      });
      const raw = new Uint8Array(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength);
      if (raw.byteLength < ARCHIVE_PREAMBLE_BYTES) {
        return yield* invalidPackage("decodeBlob", "Skill archive is truncated.");
      }
      for (let i = 0; i < ARCHIVE_MAGIC.length; i += 1) {
        if (raw[i] !== ARCHIVE_MAGIC[i]) {
          return yield* invalidPackage("decodeBlob", "Skill archive magic header is invalid.");
        }
      }
      if (raw[4] !== ARCHIVE_VERSION) {
        return yield* invalidPackage("decodeBlob", "Unsupported skill archive version.");
      }
      const headerLength = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(
        5,
        false,
      );
      if (
        headerLength === 0 ||
        headerLength > ARCHIVE_HEADER_MAX_BYTES ||
        ARCHIVE_PREAMBLE_BYTES + headerLength > raw.byteLength
      ) {
        return yield* invalidPackage("decodeBlob", "Skill archive header length is invalid.");
      }

      const headerJson = textDecoder.decode(
        raw.subarray(ARCHIVE_PREAMBLE_BYTES, ARCHIVE_PREAMBLE_BYTES + headerLength),
      );
      const header = yield* decodeArchiveHeader(headerJson).pipe(
        Effect.mapError((cause) =>
          invalidPackage("decodeBlob", "Skill archive header failed validation.", cause),
        ),
      );
      if (header.skillId !== input.skillId || header.digest !== input.digest) {
        return yield* invalidPackage(
          "decodeBlob",
          "Skill archive identity does not match requested skillId or digest.",
        );
      }

      const seenPaths = new Set<string>();
      const files: Array<{
        readonly path: string;
        readonly contentsBase64: string;
        readonly mode: number;
      }> = [];
      let offset = ARCHIVE_PREAMBLE_BYTES + headerLength;
      let totalFileBytes = 0;

      for (const entry of header.files) {
        const problem = SkillPackages.validateRelativeSkillPath(entry.path, {
          forbidReserved: true,
        });
        if (problem !== null || seenPaths.has(entry.path)) {
          return yield* invalidPackage(
            "decodeBlob",
            problem ?? "Duplicate file path in skill archive.",
          );
        }
        seenPaths.add(entry.path);
        totalFileBytes += entry.size;
        if (totalFileBytes > SKILL_BLOB_MAX_BYTES || offset + entry.size > raw.byteLength) {
          return yield* invalidPackage(
            "decodeBlob",
            "Skill archive file payloads exceed bounds or are truncated.",
          );
        }
        const fileBytes = raw.subarray(offset, offset + entry.size);
        offset += entry.size;
        const actualSha256 = Hex.encode(
          yield* digester.digest(Digest.sha256, fileBytes).pipe(Effect.orDie),
        );
        if (actualSha256 !== entry.sha256) {
          return yield* invalidPackage(
            "decodeBlob",
            "Skill archive file checksum verification failed.",
          );
        }
        files.push({
          path: entry.path,
          contentsBase64: Base64.encode(fileBytes),
          mode: entry.mode & 0o777,
        });
      }

      if (offset !== raw.byteLength) {
        return yield* invalidPackage(
          "decodeBlob",
          "Skill archive contains unexpected trailing data.",
        );
      }

      return {
        skillId: input.skillId,
        digest: input.digest,
        files,
      } satisfies SkillManager.ImportVersionArchiveInput;
    },
    Effect.mapError(mapIoError("decodeBlob")),
  );

  const importBlob = Effect.fn("SkillBlobTransfer.importBlob")(function* (input: {
    readonly skillId: SkillId;
    readonly digest: SkillDigest;
    readonly bytes: Uint8Array;
  }) {
    const decoded = yield* decodeBlob(input);
    return yield* skillManager.importVersionArchive(decoded);
  });

  const readBlobChunk = Effect.fn("SkillBlobTransfer.readBlobChunk")(
    function* (input: {
      readonly skillId: SkillId;
      readonly digest: SkillDigest;
      readonly chunkIndex: number;
    }) {
      if (
        !SAFE_SEGMENT_PATTERN.test(input.skillId) ||
        !SAFE_SEGMENT_PATTERN.test(input.digest) ||
        !Number.isInteger(input.chunkIndex) ||
        input.chunkIndex < 0
      ) {
        return yield* invalidPackage(
          "readBlobChunk",
          "Skill blob chunk request parameters are invalid.",
        );
      }
      const definition = yield* skillManager.getSyncedDefinition(input.skillId);
      if (definition === null || definition.deleted.value !== null) {
        return yield* new SkillManagerError({
          operation: "readBlobChunk",
          reason: "not-found",
          diagnostics: "Skill definition is missing or deleted.",
        });
      }
      if (definition.propagation.value.mode === "local-only") {
        return yield* new SkillManagerError({
          operation: "readBlobChunk",
          reason: "conflict",
          diagnostics: "Local-only skills cannot be exported via blob chunk transfer.",
        });
      }
      const encoded = yield* encodeBlob({ skillId: input.skillId, digest: input.digest });
      const totalBytes = encoded.byteLength;
      const totalChunks = Math.max(1, Math.ceil(totalBytes / SKILL_BLOB_CHUNK_BYTES));
      if (input.chunkIndex >= totalChunks) {
        return yield* invalidPackage("readBlobChunk", "Chunk index is out of range.");
      }
      const start = input.chunkIndex * SKILL_BLOB_CHUNK_BYTES;
      const end = Math.min(totalBytes, start + SKILL_BLOB_CHUNK_BYTES);
      return {
        skillId: input.skillId,
        digest: input.digest,
        chunkIndex: input.chunkIndex,
        totalChunks,
        totalBytes,
        dataBase64: Base64.encode(encoded.subarray(start, end)),
      } satisfies SkillBlobChunk;
    },
    Effect.mapError(mapIoError("readBlobChunk")),
  );

  // Staged-chunk bookkeeping helpers share the enclosing write/cleanup span.
  const readMetaOption = Effect.fnUntraced(function* (transferId: string) {
    const file = transferMetaPath(transferId);
    if (!(yield* fs.exists(file))) return null;
    const decoded = yield* fs
      .readFileString(file)
      .pipe(Effect.flatMap(decodeChunkMeta), Effect.option);
    return Option.getOrNull(decoded);
  });

  const sumTransferBytes = (meta: ChunkTransferMeta): number => {
    let total = 0;
    for (const size of Object.values(meta.receivedChunks)) {
      total += size;
    }
    return total;
  };

  const pruneExpiredTransfersUnlocked = Effect.fnUntraced(function* (ttlMs: number) {
    const nowMs = yield* Clock.currentTimeMillis;
    const entries = yield* fs
      .readDirectory(chunksRoot)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    let removed = 0;
    for (const entry of entries) {
      const dir = path.join(chunksRoot, entry);
      const meta = SAFE_SEGMENT_PATTERN.test(entry) ? yield* readMetaOption(entry) : null;
      if (meta !== null) {
        if (nowMs - meta.updatedAtMs >= ttlMs) {
          yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
          removed += 1;
        }
        continue;
      }
      const mtime = yield* fs.stat(dir).pipe(
        Effect.map((info) => Option.getOrNull(info.mtime)),
        Effect.orElseSucceed(() => null),
      );
      if (mtime === null || nowMs - mtime.getTime() >= ttlMs) {
        yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
        removed += 1;
      }
    }
    return removed;
  });

  const totalStagedChunkBytesUnlocked = Effect.fnUntraced(function* () {
    const entries = yield* fs
      .readDirectory(chunksRoot)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    let total = 0;
    for (const entry of entries) {
      if (!SAFE_SEGMENT_PATTERN.test(entry)) continue;
      const meta = yield* readMetaOption(entry);
      if (meta !== null) {
        total += sumTransferBytes(meta);
      }
    }
    return total;
  });

  const cleanupExpiredTransfers = Effect.fn("SkillBlobTransfer.cleanupExpiredTransfers")(
    function* (ttlMs: number = CHUNK_TRANSFER_TTL_MS) {
      return yield* chunkLock.withPermits(1)(pruneExpiredTransfersUnlocked(Math.max(0, ttlMs)));
    },
    Effect.mapError(mapIoError("cleanupExpiredTransfers")),
  );

  const abortBlobTransfer = Effect.fn("SkillBlobTransfer.abortBlobTransfer")(
    function* (transferId: string) {
      if (!SAFE_SEGMENT_PATTERN.test(transferId)) {
        return yield* invalidPackage("abortBlobTransfer", "Invalid transfer identifier.");
      }
      yield* chunkLock.withPermits(1)(
        fs.remove(transferDir(transferId), { recursive: true, force: true }),
      );
    },
    Effect.mapError(mapIoError("abortBlobTransfer")),
  );

  const writeBlobChunk = Effect.fn("SkillBlobTransfer.writeBlobChunk")(
    function* (input: {
      readonly transferId: string;
      readonly chunk: SkillBlobChunk;
      readonly ttlMs?: number | undefined;
    }) {
      const { transferId, chunk } = input;
      const ttlMs = Math.max(0, input.ttlMs ?? CHUNK_TRANSFER_TTL_MS);
      if (!SAFE_SEGMENT_PATTERN.test(transferId)) {
        return yield* invalidPackage("writeBlobChunk", "Invalid transfer identifier.");
      }
      const cleanupTransferDir = () =>
        chunkLock.withPermits(1)(
          fs.remove(transferDir(transferId), { recursive: true, force: true }).pipe(Effect.ignore),
        );
      if (
        !SAFE_SEGMENT_PATTERN.test(chunk.skillId) ||
        !SAFE_SEGMENT_PATTERN.test(chunk.digest) ||
        !Number.isInteger(chunk.chunkIndex) ||
        !Number.isInteger(chunk.totalChunks) ||
        !Number.isInteger(chunk.totalBytes) ||
        chunk.chunkIndex < 0 ||
        chunk.totalChunks <= 0 ||
        chunk.chunkIndex >= chunk.totalChunks ||
        chunk.totalChunks > MAX_CHUNKS_PER_TRANSFER ||
        chunk.totalBytes <= 0 ||
        chunk.totalBytes > SKILL_BLOB_MAX_BYTES
      ) {
        yield* cleanupTransferDir();
        return yield* invalidPackage("writeBlobChunk", "Skill blob chunk metadata is invalid.");
      }

      const chunkBytes = yield* Effect.fromResult(Base64.decode(chunk.dataBase64)).pipe(
        Effect.tapError(() => cleanupTransferDir()),
        Effect.mapError((cause) =>
          invalidPackage("writeBlobChunk", "Skill blob chunk data is not valid base64.", cause),
        ),
      );
      if (chunkBytes.byteLength === 0 || chunkBytes.byteLength > SKILL_BLOB_CHUNK_BYTES) {
        yield* cleanupTransferDir();
        return yield* invalidPackage(
          "writeBlobChunk",
          "Skill blob chunk byte size exceeds the 512 KiB limit.",
        );
      }

      const staged = yield* chunkLock.withPermits(1)(
        Effect.gen(function* () {
          yield* pruneExpiredTransfersUnlocked(ttlMs);
          const nowMs = yield* Clock.currentTimeMillis;
          const dir = transferDir(transferId);
          const existingMeta = yield* readMetaOption(transferId);
          if (existingMeta !== null) {
            if (
              existingMeta.skillId !== chunk.skillId ||
              existingMeta.digest !== chunk.digest ||
              existingMeta.totalChunks !== chunk.totalChunks ||
              existingMeta.totalBytes !== chunk.totalBytes
            ) {
              yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
              return yield* invalidPackage(
                "writeBlobChunk",
                "Skill blob chunk does not match active transfer metadata.",
              );
            }
          }

          const previousChunkSize = existingMeta?.receivedChunks[String(chunk.chunkIndex)] ?? 0;
          const currentTransferBytes = existingMeta !== null ? sumTransferBytes(existingMeta) : 0;
          const nextTransferBytes =
            currentTransferBytes - previousChunkSize + chunkBytes.byteLength;
          if (nextTransferBytes > chunk.totalBytes || nextTransferBytes > SKILL_BLOB_MAX_BYTES) {
            yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
            return yield* invalidPackage(
              "writeBlobChunk",
              "Skill blob transfer exceeds declared or maximum byte size.",
            );
          }

          const currentTotalStaged = yield* totalStagedChunkBytesUnlocked();
          const nextTotalStaged = currentTotalStaged - previousChunkSize + chunkBytes.byteLength;
          if (nextTotalStaged > SKILL_BLOB_MAX_BYTES) {
            yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
            return yield* invalidPackage(
              "writeBlobChunk",
              "Skill blob chunk staging quota (25 MiB) exceeded.",
            );
          }

          yield* fs.makeDirectory(dir, { recursive: true });
          const nextReceivedChunks: Record<string, number> = {
            ...existingMeta?.receivedChunks,
            [String(chunk.chunkIndex)]: chunkBytes.byteLength,
          };
          const nextMeta: ChunkTransferMeta = {
            transferId: TrimmedNonEmptyString.make(transferId),
            skillId: chunk.skillId,
            digest: chunk.digest,
            totalChunks: chunk.totalChunks,
            totalBytes: chunk.totalBytes,
            createdAtMs: existingMeta?.createdAtMs ?? nowMs,
            updatedAtMs: nowMs,
            receivedChunks: nextReceivedChunks,
          };
          yield* fs.writeFile(transferChunkPath(transferId, chunk.chunkIndex), chunkBytes);
          const encodedMeta = yield* encodeChunkMeta(nextMeta);
          yield* fs.writeFileString(transferMetaPath(transferId), encodedMeta);

          const receivedCount = Object.keys(nextReceivedChunks).length;
          if (receivedCount < chunk.totalChunks) {
            return {
              completed: false as const,
              receivedChunks: receivedCount,
              totalChunks: chunk.totalChunks,
            };
          }

          return yield* Effect.gen(function* () {
            const assembled = new Uint8Array(chunk.totalBytes);
            let offset = 0;
            for (let index = 0; index < chunk.totalChunks; index += 1) {
              const part = yield* fs.readFile(transferChunkPath(transferId, index));
              if (offset + part.byteLength > chunk.totalBytes) {
                return yield* invalidPackage(
                  "writeBlobChunk",
                  "Assembled skill blob exceeds declared byte length.",
                );
              }
              assembled.set(part, offset);
              offset += part.byteLength;
            }
            if (offset !== chunk.totalBytes) {
              return yield* invalidPackage(
                "writeBlobChunk",
                "Assembled skill blob byte length does not match totalBytes.",
              );
            }
            return {
              completed: true as const,
              assembled,
              totalChunks: chunk.totalChunks,
            };
          }).pipe(
            Effect.ensuring(fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)),
          );
        }),
      );

      if (!staged.completed) {
        return staged satisfies WriteBlobChunkResult;
      }
      const importResult = yield* importBlob({
        skillId: chunk.skillId,
        digest: chunk.digest,
        bytes: staged.assembled,
      });
      return {
        completed: true,
        receivedChunks: staged.totalChunks,
        totalChunks: staged.totalChunks,
        importResult,
      } satisfies WriteBlobChunkResult;
    },
    Effect.mapError(mapIoError("writeBlobChunk")),
  );

  return SkillBlobTransfer.of({
    encodeBlob,
    decodeBlob,
    importBlob,
    readBlobChunk,
    writeBlobChunk,
    abortBlobTransfer,
    cleanupExpiredTransfers,
  });
});

export const layer = Layer.effect(SkillBlobTransfer, make);
