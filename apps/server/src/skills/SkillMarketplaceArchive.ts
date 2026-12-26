import * as NodeUtil from "node:util";
import * as NodeStream from "@effect/platform-node/NodeStream";
import {
  SKILL_BLOB_MAX_BYTES,
  SKILL_BLOB_MAX_FILES,
  SkillManagerError,
  type SkillFailureReason,
} from "@t3tools/contracts";
import {
  isCommandMissingCause,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { sanitizeFailureText } from "@t3tools/provider-core/server/failure";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Yauzl from "yauzl";
import { validateRelativeSkillPath } from "./SkillPackages.ts";

export const MARKETPLACE_HTTP_TIMEOUT_MS = 15_000;
export const MARKETPLACE_MAX_REDIRECTS = 5;
export const MARKETPLACE_MAX_JSON_BYTES = 2 * 1024 * 1024;
export const MARKETPLACE_MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;

const MAX_ERROR_BODY_SNIPPET_BYTES = 4096;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "proxy-authorization",
  "cookie",
]);
const SAFE_SKILL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const GITHUB_REPO_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const GIT_SCP_URL_PATTERN =
  /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})@([a-zA-Z0-9][a-zA-Z0-9.-]{0,252}):([^:\s]+)$/;
const FORBIDDEN_ZIP_SEGMENTS = new Set([".git", "node_modules"]);
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const WHITESPACE_OR_CONTROL_PATTERN = /[\s\u0000-\u001f\u007f]/;
const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

const isSkillManagerError = Schema.is(SkillManagerError);
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export type MarketplaceFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export class MarketplaceHttpClient extends Context.Service<
  MarketplaceHttpClient,
  {
    readonly fetch: MarketplaceFetchFn;
  }
>()("t3/skills/SkillMarketplaceArchive/MarketplaceHttpClient") {}

export interface FetchBoundedOptions {
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly maxRedirects?: number | undefined;
  readonly allowHttp?: boolean | undefined;
  readonly operation?: string | undefined;
  readonly fetch?: MarketplaceFetchFn | undefined;
}

export interface BoundedHttpResponse {
  readonly url: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly bytes: Uint8Array;
}

export interface ExtractedZipArchive {
  readonly rootDir: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}

export type ParsedMarketplaceSource =
  | {
      readonly kind: "relative";
      readonly path: string;
    }
  | {
      readonly kind: "git";
      readonly url: string;
      readonly ref?: string;
      readonly path?: string;
    }
  | {
      readonly kind: "archive";
      readonly url: string;
      readonly path?: string;
    };

export interface ParsedMarketplaceEntry {
  readonly name: string;
  readonly description: string;
  readonly version?: string;
  readonly author?: string;
  readonly category?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly source: ParsedMarketplaceSource;
}

export interface ParsedMarketplaceManifest {
  readonly name?: string;
  readonly owner?: string;
  readonly baseLocator: string;
  readonly entries: ReadonlyArray<ParsedMarketplaceEntry>;
  readonly skippedCount: number;
}

const invalidPackage = (operation: string, diagnostics: string, cause?: unknown) =>
  new SkillManagerError({
    operation,
    reason: "invalid-package",
    diagnostics,
    ...(cause !== undefined ? { cause } : {}),
  });

function redactUrlForDiagnostics(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return sanitizeFailureText(`${parsed.origin}${parsed.pathname}`, 512);
  } catch {
    return "[invalid-url]";
  }
}

function parseHttpUrlSync(
  rawUrl: string,
  allowHttp: boolean,
): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly reason: string } {
  if (rawUrl.length === 0 || rawUrl.startsWith("-") || WHITESPACE_OR_CONTROL_PATTERN.test(rawUrl)) {
    return {
      ok: false,
      reason: "URL must not be empty, start with '-', or contain whitespace or control characters.",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "URL is malformed." };
  }
  const allowed = allowHttp
    ? parsed.protocol === "https:" || parsed.protocol === "http:"
    : parsed.protocol === "https:";
  if (!allowed) {
    return {
      ok: false,
      reason: `URL protocol "${parsed.protocol}" is not allowed.`,
    };
  }
  if (parsed.hostname.length === 0) {
    return { ok: false, reason: "URL must include a hostname." };
  }
  return { ok: true, url: parsed };
}

export function isLocalLoopbackHttpUrl(rawUrl: string): boolean {
  const checked = parseHttpUrlSync(rawUrl, true);
  if (!checked.ok || checked.url.protocol !== "http:") return false;
  const host = checked.url.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

export function isJsonManifestUrl(raw: string): boolean {
  if (raw.length === 0 || raw.startsWith("-")) return false;
  const lower = raw.toLowerCase();
  if (!lower.startsWith("https://") && !lower.startsWith("http://")) return false;
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      parsed.pathname.toLowerCase().endsWith(".json")
    );
  } catch {
    return false;
  }
}

function isHttpsUrlSync(rawUrl: string): boolean {
  return parseHttpUrlSync(rawUrl.trim(), false).ok;
}

function isAllowedArchiveUrl(url: URL, manifestIsHttps: boolean): boolean {
  if (url.protocol === "https:") return true;
  if (manifestIsHttps) return false;
  return isLocalLoopbackHttpUrl(url.toString());
}

export const validateMarketplaceHttpUrl = Effect.fn(
  "SkillMarketplaceArchive.validateMarketplaceHttpUrl",
)(function* (
  rawUrl: string,
  options?: { readonly allowHttp?: boolean; readonly operation?: string },
) {
  const checked = parseHttpUrlSync(rawUrl, options?.allowHttp === true);
  if (!checked.ok) {
    return yield* invalidPackage(options?.operation ?? "fetch", checked.reason);
  }
  return checked.url;
});

function resolveRedirectTargetSync(location: string, base: URL): string | null {
  if (location.length === 0 || CONTROL_CHAR_PATTERN.test(location)) {
    return null;
  }
  try {
    return new URL(location, base).toString();
  } catch {
    return null;
  }
}

function stripSensitiveHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) {
      next[key] = value;
    }
  }
  return next;
}

function mapHttpStatusReason(status: number): SkillFailureReason {
  if (status === 401 || status === 403) return "authentication";
  if (status === 404) return "not-found";
  return "network";
}

async function cancelStreamQuietly(stream: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!stream) return;
  try {
    await stream.cancel();
  } catch {
    // Best-effort cleanup on abort or redirect.
  }
}

async function cancelReaderQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // Best-effort cleanup when cancelling an active body reader.
  }
}

async function readBoundedErrorSnippet(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_BODY_SNIPPET_BYTES && !signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = MAX_ERROR_BODY_SNIPPET_BYTES - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= MAX_ERROR_BODY_SNIPPET_BYTES) {
        await cancelReaderQuietly(reader);
        break;
      }
    }
  } catch {
    // Ignore read failures while formatting an HTTP error snippet.
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors when the stream already errored.
    }
  }
  if (total === 0) return "";
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

type SingleHopOutcome =
  | {
      readonly _tag: "redirect";
      readonly status: number;
      readonly location: string | null;
    }
  | {
      readonly _tag: "ok";
      readonly status: number;
      readonly contentType: string | null;
      readonly bytes: Uint8Array;
    };

async function runSingleHopFetch(
  input: {
    readonly fetchFn: MarketplaceFetchFn;
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly maxBytes: number;
    readonly operation: string;
  },
  effectSignal: AbortSignal,
): Promise<SingleHopOutcome> {
  const localController = new AbortController();
  const signal = AbortSignal.any([effectSignal, localController.signal]);
  const response = await input.fetchFn(input.url, {
    method: "GET",
    headers: input.headers,
    redirect: "manual",
    signal,
  });

  if (REDIRECT_STATUSES.has(response.status)) {
    const location = response.headers.get("location");
    await cancelStreamQuietly(response.body);
    return {
      _tag: "redirect",
      status: response.status,
      location,
    };
  }

  if (response.status < 200 || response.status >= 300) {
    const snippet = await readBoundedErrorSnippet(response.body, signal);
    const cleanedSnippet = sanitizeFailureText(NodeUtil.stripVTControlCharacters(snippet), 1000);
    const suffix = cleanedSnippet.length > 0 ? ` ${cleanedSnippet}` : "";
    throw new SkillManagerError({
      operation: input.operation,
      reason: mapHttpStatusReason(response.status),
      diagnostics: `HTTP ${response.status} from ${redactUrlForDiagnostics(input.url)}.${suffix}`,
    });
  }

  const rawContentLength = response.headers.get("content-length");
  if (rawContentLength !== null && /^\s*\d+\s*$/.test(rawContentLength)) {
    const declaredLength = Number(rawContentLength.trim());
    if (Number.isFinite(declaredLength) && declaredLength > input.maxBytes) {
      localController.abort();
      await cancelStreamQuietly(response.body);
      throw new SkillManagerError({
        operation: input.operation,
        reason: "invalid-package",
        diagnostics: `Response Content-Length (${declaredLength} bytes) exceeds limit of ${input.maxBytes} bytes.`,
      });
    }
  }

  if (response.body === null) {
    return {
      _tag: "ok",
      status: response.status,
      contentType: response.headers.get("content-type"),
      bytes: new Uint8Array(0),
    };
  }

  const reader = response.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const chunks: Array<Uint8Array> = [];
  let totalBytes = 0;
  try {
    while (true) {
      if (signal.aborted) {
        await cancelReaderQuietly(reader);
        throw new SkillManagerError({
          operation: input.operation,
          reason: "network",
          diagnostics: `Request to ${redactUrlForDiagnostics(input.url)} was aborted.`,
        });
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > input.maxBytes) {
        localController.abort();
        await cancelReaderQuietly(reader);
        throw new SkillManagerError({
          operation: input.operation,
          reason: "invalid-package",
          diagnostics: `Response body exceeds limit of ${input.maxBytes} bytes.`,
        });
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors when the stream already closed or cancelled.
    }
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    _tag: "ok",
    status: response.status,
    contentType: response.headers.get("content-type"),
    bytes: merged,
  };
}

// Runs inside fetchBoundedBytes's span so redirect hops stay grouped under one operation.
const resolveFetchFn = Effect.fnUntraced(function* (override?: MarketplaceFetchFn) {
  if (override) return override;
  const injected = yield* Effect.serviceOption(MarketplaceHttpClient);
  if (Option.isSome(injected)) return injected.value.fetch;
  return yield* FetchHttpClient.Fetch;
});

const executeSingleHop = Effect.fn("SkillMarketplaceArchive.httpHop")(function* (input: {
  readonly fetchFn: MarketplaceFetchFn;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly operation: string;
}) {
  return yield* Effect.tryPromise({
    try: (signal) => runSingleHopFetch(input, signal),
    catch: (cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({
            operation: input.operation,
            reason: "network",
            diagnostics: `Request to ${redactUrlForDiagnostics(input.url)} failed: ${sanitizeFailureText(NodeUtil.stripVTControlCharacters(cause instanceof Error ? cause.message : String(cause)), 1000)}`,
            cause,
          }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(input.timeoutMs),
      orElse: () =>
        Effect.fail(
          new SkillManagerError({
            operation: input.operation,
            reason: "network",
            diagnostics: `Request to ${redactUrlForDiagnostics(input.url)} timed out after ${input.timeoutMs}ms.`,
          }),
        ),
    }),
  );
});

export const fetchBoundedBytes = Effect.fn("SkillMarketplaceArchive.fetchBoundedBytes")(function* (
  url: string,
  options?: FetchBoundedOptions,
): Effect.fn.Return<BoundedHttpResponse, SkillManagerError> {
  const operation = options?.operation ?? "fetch";
  const timeoutMs = options?.timeoutMs ?? MARKETPLACE_HTTP_TIMEOUT_MS;
  const maxBytes = options?.maxBytes ?? MARKETPLACE_MAX_ARCHIVE_BYTES;
  const maxRedirects = options?.maxRedirects ?? MARKETPLACE_MAX_REDIRECTS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return yield* invalidPackage(operation, "HTTP timeout must be a positive number.");
  }
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    return yield* invalidPackage(operation, "HTTP byte limit must be non-negative.");
  }
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0) {
    return yield* invalidPackage(operation, "HTTP redirect limit must be a non-negative integer.");
  }

  const fetchFn = yield* resolveFetchFn(options?.fetch);
  let currentUrl = yield* validateMarketplaceHttpUrl(url, {
    ...(options?.allowHttp !== undefined ? { allowHttp: options.allowHttp } : {}),
    operation,
  });
  let currentHeaders: Record<string, string> = options?.headers ? { ...options.headers } : {};

  for (let redirectCount = 0; ; redirectCount += 1) {
    const hop = yield* executeSingleHop({
      fetchFn,
      url: currentUrl.toString(),
      headers: currentHeaders,
      maxBytes,
      timeoutMs,
      operation,
    });
    if (hop._tag === "ok") {
      return {
        url: currentUrl.toString(),
        status: hop.status,
        contentType: hop.contentType,
        bytes: hop.bytes,
      };
    }
    if (redirectCount >= maxRedirects) {
      return yield* new SkillManagerError({
        operation,
        reason: "network",
        diagnostics: `Too many redirects while fetching ${redactUrlForDiagnostics(currentUrl.toString())} (limit ${maxRedirects}).`,
      });
    }
    if (!hop.location) {
      return yield* new SkillManagerError({
        operation,
        reason: "network",
        diagnostics: `Redirect HTTP ${hop.status} from ${redactUrlForDiagnostics(currentUrl.toString())} had no Location header.`,
      });
    }
    const nextRawUrl = resolveRedirectTargetSync(hop.location, currentUrl);
    if (nextRawUrl === null) {
      return yield* invalidPackage(operation, "Redirect Location header is invalid.");
    }
    // Never downgrade an HTTPS hop to HTTP, or redirect a local loopback HTTP hop to remote HTTP.
    const nextUrl = yield* validateMarketplaceHttpUrl(nextRawUrl, {
      allowHttp:
        currentUrl.protocol === "http:" &&
        options?.allowHttp === true &&
        (!isLocalLoopbackHttpUrl(currentUrl.toString()) || isLocalLoopbackHttpUrl(nextRawUrl)),
      operation,
    });
    if (nextUrl.origin !== currentUrl.origin) {
      currentHeaders = stripSensitiveHeaders(currentHeaders);
    }
    currentUrl = nextUrl;
  }
});

export const fetchBoundedJson = Effect.fn("SkillMarketplaceArchive.fetchBoundedJson")(function* (
  url: string,
  options?: FetchBoundedOptions,
): Effect.fn.Return<unknown, SkillManagerError> {
  const operation = options?.operation ?? "fetch";
  const headers: Record<string, string> = options?.headers ? { ...options.headers } : {};
  const hasAccept = Object.keys(headers).some((key) => key.toLowerCase() === "accept");
  if (!hasAccept) {
    headers.Accept = "application/json";
  }
  const response = yield* fetchBoundedBytes(url, {
    ...options,
    headers,
    maxBytes: options?.maxBytes ?? MARKETPLACE_MAX_JSON_BYTES,
  });
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(response.bytes),
    catch: (cause) => invalidPackage(operation, "Response body was not valid UTF-8.", cause),
  });
  return yield* decodeUnknownJson(text).pipe(
    Effect.mapError((cause) =>
      invalidPackage(operation, "Response body was not valid JSON.", cause),
    ),
  );
});

const openZipBuffer = Effect.fn("SkillMarketplaceArchive.openZipBuffer")(function* (
  archiveBytes: Uint8Array,
) {
  const buffer = Buffer.from(archiveBytes.buffer, archiveBytes.byteOffset, archiveBytes.byteLength);
  const opened = yield* Effect.acquireRelease(
    Effect.callback<
      {
        readonly zip: Yauzl.ZipFile;
        readonly error: () => SkillManagerError | undefined;
        readonly close: Effect.Effect<void>;
      },
      SkillManagerError
    >((resume) => {
      Yauzl.fromBuffer(
        buffer,
        { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: true },
        (error, zip) => {
          if (error || !zip) {
            resume(
              Effect.fail(invalidPackage("extract", "Archive is not a valid ZIP file.", error)),
            );
            return;
          }
          let archiveError: SkillManagerError | undefined;
          zip.on("error", (cause: unknown) => {
            archiveError = invalidPackage("extract", "Archive could not be read.", cause);
          });
          resume(
            Effect.succeed({
              zip,
              error: () => archiveError,
              // BufferSlicer.unref() is synchronous and never emits a "close" event.
              close: Effect.sync(() => {
                if (zip.isOpen) zip.close();
              }),
            }),
          );
        },
      );
    }),
    (handle) => handle.close,
  );

  const next = Effect.callback<Yauzl.Entry | null, SkillManagerError>((resume) => {
    const existingError = opened.error();
    if (existingError) {
      resume(Effect.fail(existingError));
      return;
    }
    const cleanup = () => {
      opened.zip.removeListener("entry", onEntry);
      opened.zip.removeListener("end", onEnd);
      opened.zip.removeListener("error", onError);
    };
    const onEntry = (entry: Yauzl.Entry) => {
      cleanup();
      resume(Effect.succeed(entry));
    };
    const onEnd = () => {
      cleanup();
      resume(Effect.succeed(null));
    };
    const onError = (cause: unknown) => {
      cleanup();
      resume(Effect.fail(invalidPackage("extract", "Archive contains an invalid entry.", cause)));
    };
    opened.zip.once("entry", onEntry);
    opened.zip.once("end", onEnd);
    opened.zip.once("error", onError);
    opened.zip.readEntry();
    return Effect.sync(cleanup);
  });

  const openEntryStream = (entry: Yauzl.Entry) =>
    Effect.acquireRelease(
      Effect.callback<
        {
          readonly readable: NodeJS.ReadableStream & {
            destroy: () => void;
            pause: () => void;
            removeListener: (
              event: string,
              listener: (...args: ReadonlyArray<unknown>) => void,
            ) => void;
          };
          readonly getEarlyError: () => unknown;
          readonly detachEarlyError: () => void;
        },
        SkillManagerError
      >((resume) => {
        opened.zip.openReadStream(entry, (cause, readable) => {
          if (cause || !readable) {
            resume(
              Effect.fail(invalidPackage("extract", "Archive entry could not be read.", cause)),
            );
            return;
          }
          // Pause and trap synchronous/setImmediate errors until the consumer attaches its listener.
          let earlyError: unknown;
          const onEarlyError = (error: unknown) => {
            earlyError = error;
          };
          readable.on("error", onEarlyError);
          readable.pause();
          resume(
            Effect.succeed({
              readable,
              getEarlyError: () => earlyError,
              detachEarlyError: () => {
                readable.removeListener("error", onEarlyError);
              },
            }),
          );
        });
      }),
      ({ readable, detachEarlyError }) =>
        Effect.sync(() => {
          detachEarlyError();
          // yauzl forwards inflate errors via setImmediate; keep a sink so teardown never throws uncaught.
          readable.on("error", () => {});
          readable.destroy();
        }),
    );

  return { next, openEntryStream };
});

function isInsideRoot(root: string, target: string, sep: string): boolean {
  return target === root || target.startsWith(root + sep);
}

function shouldIgnoreZipEntry(segments: ReadonlyArray<string>): boolean {
  if (segments.length === 0) return false;
  if (segments.includes("__MACOSX")) return true;
  return segments.at(-1) === ".DS_Store";
}

export const extractZipArchiveSafe = Effect.fn("SkillMarketplaceArchive.extractZipArchiveSafe")(
  function* (
    archiveBytes: Uint8Array,
    destDir: string,
  ): Effect.fn.Return<ExtractedZipArchive, SkillManagerError, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (archiveBytes.byteLength === 0 || archiveBytes.byteLength > MARKETPLACE_MAX_ARCHIVE_BYTES) {
      return yield* invalidPackage(
        "extract",
        `Archive size (${archiveBytes.byteLength} bytes) is empty or exceeds ${MARKETPLACE_MAX_ARCHIVE_BYTES} bytes.`,
      );
    }

    const extract = Effect.gen(function* () {
      yield* fs.makeDirectory(destDir, { recursive: true });
      const destRoot = yield* fs.realPath(destDir);
      const archive = yield* openZipBuffer(archiveBytes);
      const seenFiles = new Set<string>();
      const seenDirs = new Map<string, string>();
      const registerDirChain = (dirSegments: ReadonlyArray<string>): string | null => {
        let prefix = "";
        for (const segment of dirSegments) {
          prefix = prefix.length === 0 ? segment : `${prefix}/${segment}`;
          const key = prefix.toLowerCase();
          if (seenFiles.has(key)) {
            return `Archive directory "${prefix}" conflicts with an existing file entry.`;
          }
          const existing = seenDirs.get(key);
          if (existing !== undefined && existing !== prefix) {
            return `Archive contains case-conflicting directory entries "${existing}" and "${prefix}".`;
          }
          seenDirs.set(key, prefix);
        }
        return null;
      };
      let fileCount = 0;
      let dirCount = 0;
      let totalBytes = 0;

      while (true) {
        const entry = yield* archive.next;
        if (entry === null) break;

        if ((entry.generalPurposeBitFlag & 0x1) !== 0) {
          return yield* invalidPackage("extract", "Encrypted ZIP archives are not supported.");
        }

        const unixFileType = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (unixFileType === 0o120000) {
          return yield* invalidPackage("extract", "Archive contains a symbolic link entry.");
        }
        if (unixFileType !== 0 && unixFileType !== 0o100000 && unixFileType !== 0o040000) {
          return yield* invalidPackage(
            "extract",
            "Archive contains an unsupported special file entry.",
          );
        }

        const rawName = entry.fileName;
        const isDirectory = rawName.endsWith("/") || unixFileType === 0o040000;
        const normalized = rawName.endsWith("/") ? rawName.slice(0, -1) : rawName;

        const pathProblem = validateRelativeSkillPath(normalized, { forbidReserved: false });
        if (pathProblem !== null) {
          return yield* invalidPackage("extract", pathProblem);
        }
        const segments = normalized.split("/");
        if (shouldIgnoreZipEntry(segments)) {
          continue;
        }
        if (segments.some((segment) => FORBIDDEN_ZIP_SEGMENTS.has(segment.toLowerCase()))) {
          return yield* invalidPackage(
            "extract",
            "Archive contains a forbidden .git or node_modules entry.",
          );
        }

        const targetPath = path.join(destRoot, ...segments);
        if (isDirectory) {
          const conflict = registerDirChain(segments);
          if (conflict !== null) {
            return yield* invalidPackage("extract", conflict);
          }
          dirCount += 1;
          if (dirCount > SKILL_BLOB_MAX_FILES) {
            return yield* invalidPackage(
              "extract",
              `Archive exceeds maximum directory limit of ${SKILL_BLOB_MAX_FILES}.`,
            );
          }
          yield* fs.makeDirectory(targetPath, { recursive: true });
          const realDir = yield* fs.realPath(targetPath);
          if (!isInsideRoot(destRoot, realDir, path.sep)) {
            return yield* invalidPackage("extract", "Archive directory escaped destination root.");
          }
          continue;
        }

        if (segments.length > 1) {
          const conflict = registerDirChain(segments.slice(0, -1));
          if (conflict !== null) {
            return yield* invalidPackage("extract", conflict);
          }
        }
        const normalizedKey = normalized.toLowerCase();
        if (seenFiles.has(normalizedKey) || seenDirs.has(normalizedKey)) {
          return yield* invalidPackage(
            "extract",
            `Archive contains duplicate or conflicting entry "${normalized}".`,
          );
        }
        seenFiles.add(normalizedKey);

        fileCount += 1;
        if (fileCount > SKILL_BLOB_MAX_FILES) {
          return yield* invalidPackage(
            "extract",
            `Archive exceeds maximum file count of ${SKILL_BLOB_MAX_FILES}.`,
          );
        }
        if (entry.uncompressedSize > SKILL_BLOB_MAX_BYTES) {
          return yield* invalidPackage(
            "extract",
            `Archive entry exceeds maximum extracted size of ${SKILL_BLOB_MAX_BYTES} bytes.`,
          );
        }

        const parentDir = path.dirname(targetPath);
        yield* fs.makeDirectory(parentDir, { recursive: true });
        const realParent = yield* fs.realPath(parentDir);
        if (!isInsideRoot(destRoot, realParent, path.sep)) {
          return yield* invalidPackage("extract", "Archive path escaped destination root.");
        }
        if (yield* fs.exists(targetPath)) {
          return yield* invalidPackage(
            "extract",
            `Archive entry "${normalized}" conflicts with an existing path.`,
          );
        }

        yield* Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fs.open(targetPath, { flag: "w" });
            const { readable, getEarlyError, detachEarlyError } =
              yield* archive.openEntryStream(entry);
            const earlyError = getEarlyError();
            if (earlyError !== undefined) {
              return yield* invalidPackage(
                "extract",
                "Archive entry failed to decompress.",
                earlyError,
              );
            }
            const chunkStream = NodeStream.fromReadable<Uint8Array, SkillManagerError>({
              evaluate: () => {
                detachEarlyError();
                return readable;
              },
              onError: (cause) =>
                invalidPackage("extract", "Archive entry failed to decompress.", cause),
            });
            yield* Stream.runForEach(chunkStream, (chunk) =>
              Effect.gen(function* () {
                totalBytes += chunk.byteLength;
                if (totalBytes > SKILL_BLOB_MAX_BYTES) {
                  readable.on("error", () => {});
                  readable.destroy();
                  return yield* invalidPackage(
                    "extract",
                    `Archive exceeds maximum extracted size of ${SKILL_BLOB_MAX_BYTES} bytes.`,
                  );
                }
                yield* file.writeAll(chunk);
              }),
            );
          }),
        );

        const realTarget = yield* fs.realPath(targetPath);
        if (!isInsideRoot(destRoot, realTarget, path.sep)) {
          return yield* invalidPackage("extract", "Extracted file escaped destination root.");
        }
        const unixPerms = (entry.externalFileAttributes >>> 16) & 0o777;
        const safeMode = (unixPerms & 0o111) !== 0 ? 0o755 : 0o644;
        yield* fs.chmod(targetPath, safeMode);
      }

      let rootDir = destRoot;
      const hasTopLevelSkillMd = yield* fs.exists(path.join(destRoot, "SKILL.md"));
      if (!hasTopLevelSkillMd) {
        const topEntries = (yield* fs.readDirectory(destRoot)).filter(
          (name) => !name.startsWith(".") && name !== "__MACOSX",
        );
        if (topEntries.length === 1) {
          const singleChild = path.join(destRoot, topEntries[0]!);
          const stat = yield* fs.stat(singleChild);
          if (stat.type === "Directory") {
            const realChild = yield* fs.realPath(singleChild);
            if (isInsideRoot(destRoot, realChild, path.sep)) {
              rootDir = realChild;
            }
          }
        }
      }

      return { rootDir, fileCount, totalBytes };
    });

    return yield* extract.pipe(
      Effect.scoped,
      Effect.mapError((cause) =>
        isSkillManagerError(cause)
          ? cause
          : invalidPackage("extract", "Failed to extract ZIP archive.", cause),
      ),
      Effect.onError(() =>
        fs.remove(destDir, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  },
);

function validateGitCloneUrlSync(
  rawUrl: string,
): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly reason: string } {
  if (rawUrl.length === 0 || rawUrl.startsWith("-") || WHITESPACE_OR_CONTROL_PATTERN.test(rawUrl)) {
    return {
      ok: false,
      reason:
        "Git URL must not be empty, start with '-', or contain whitespace or control characters.",
    };
  }
  const lower = rawUrl.toLowerCase();
  if (lower.startsWith("file:") || lower.startsWith("ext:") || rawUrl.includes("::")) {
    return { ok: false, reason: "Git URL uses a disallowed protocol." };
  }
  if (lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("ssh://")) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, reason: "Git URL is malformed." };
    }
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "ssh:") ||
      parsed.hostname.length === 0 ||
      parsed.hostname.startsWith("-")
    ) {
      return { ok: false, reason: "Git URL protocol or host is invalid." };
    }
    if (parsed.protocol === "ssh:") {
      if (parsed.username.length > 0) {
        let decodedUsername: string;
        try {
          decodedUsername = decodeURIComponent(parsed.username);
        } catch {
          return { ok: false, reason: "Git SSH URL username is malformed." };
        }
        if (
          parsed.username.startsWith("-") ||
          decodedUsername.startsWith("-") ||
          WHITESPACE_OR_CONTROL_PATTERN.test(parsed.username) ||
          WHITESPACE_OR_CONTROL_PATTERN.test(decodedUsername)
        ) {
          return { ok: false, reason: "Git SSH URL username is invalid." };
        }
      }
      let decodedHostname: string;
      try {
        decodedHostname = decodeURIComponent(parsed.hostname);
      } catch {
        return { ok: false, reason: "Git SSH URL host is malformed." };
      }
      if (decodedHostname.startsWith("-") || WHITESPACE_OR_CONTROL_PATTERN.test(decodedHostname)) {
        return { ok: false, reason: "Git SSH URL host is invalid." };
      }
    }
    return { ok: true, url: rawUrl };
  }
  const scpMatch = GIT_SCP_URL_PATTERN.exec(rawUrl);
  if (scpMatch) {
    const repoPath = scpMatch[3]!;
    if (
      repoPath.startsWith("-") ||
      repoPath.startsWith("/") ||
      repoPath.includes("\\") ||
      repoPath.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      return { ok: false, reason: "Git SCP repository path is invalid." };
    }
    return { ok: true, url: rawUrl };
  }
  return {
    ok: false,
    reason: "Git URL must use https://, http://, ssh://, or standard user@host:owner/repo form.",
  };
}

export const validateGitCloneUrl = Effect.fn("SkillMarketplaceArchive.validateGitCloneUrl")(
  function* (rawUrl: string) {
    const checked = validateGitCloneUrlSync(rawUrl);
    if (!checked.ok) {
      return yield* invalidPackage("fetch", checked.reason);
    }
    return checked.url;
  },
);

export function isSafeGitRef(ref: string): boolean {
  if (
    ref.length === 0 ||
    ref.length > 255 ||
    ref.startsWith("-") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.endsWith(".lock") ||
    WHITESPACE_OR_CONTROL_PATTERN.test(ref) ||
    ref.includes("..") ||
    ref.includes("@{") ||
    /[~^:?*[\\]/.test(ref)
  ) {
    return false;
  }
  return true;
}

function classifyGitCloneFailure(diagnostic: string): SkillFailureReason {
  if (
    /authentication failed|could not read username|permission denied|unauthori[sz]ed|access denied|\b401\b|\b403\b/i.test(
      diagnostic,
    )
  ) {
    return "authentication";
  }
  if (
    /repository .* not found|does not appear to be a git repository|remote branch .* not found|not found|\b404\b/i.test(
      diagnostic,
    )
  ) {
    return "not-found";
  }
  if (
    /could not resolve host|connection refused|timed out|unable to access|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|failed to connect|network/i.test(
      diagnostic,
    )
  ) {
    return "network";
  }
  return "installer-failed";
}

export const cloneGitRepositorySafe = Effect.fn("SkillMarketplaceArchive.cloneGitRepositorySafe")(
  function* (input: {
    readonly url: string;
    readonly destination: string;
    readonly ref?: string | undefined;
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly environment: NodeJS.ProcessEnv;
  }): Effect.fn.Return<void, SkillManagerError> {
    const safeUrl = yield* validateGitCloneUrl(input.url);
    let safeRef: string | undefined;
    if (input.ref !== undefined) {
      const trimmedRef = input.ref.trim();
      if (trimmedRef.length === 0 || !isSafeGitRef(trimmedRef)) {
        return yield* invalidPackage("fetch", "Git ref is invalid.");
      }
      safeRef = trimmedRef;
    }
    if (
      input.destination.length === 0 ||
      input.destination.startsWith("-") ||
      CONTROL_CHAR_PATTERN.test(input.destination)
    ) {
      return yield* invalidPackage("fetch", "Git clone destination is invalid.");
    }

    const env: NodeJS.ProcessEnv = {
      ...input.environment,
      GIT_TERMINAL_PROMPT: "0",
    };
    const args: Array<string> = [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "protocol.file.allow=never",
      "-c",
      "protocol.ext.allow=never",
      "clone",
      "--depth",
      "1",
      "--no-recurse-submodules",
      "--single-branch",
    ];
    if (safeRef !== undefined) {
      args.push("--branch", safeRef);
    }
    args.push("--", safeUrl, input.destination);

    const resolved = yield* resolveSpawnCommand("git", args, { env });
    const result = yield* spawnAndCollect(
      "git",
      ChildProcess.make(resolved.command, resolved.args, {
        env,
        shell: resolved.shell,
      }),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
      Effect.timeoutOrElse({
        duration: Duration.minutes(2),
        orElse: () =>
          Effect.fail(
            new SkillManagerError({
              operation: "fetch",
              reason: "network",
              diagnostics: "Git clone timed out after 2 minutes.",
            }),
          ),
      }),
      Effect.mapError((cause) =>
        isSkillManagerError(cause)
          ? cause
          : new SkillManagerError({
              operation: "fetch",
              reason: isCommandMissingCause(cause) ? "installer-missing" : "installer-failed",
              diagnostics: sanitizeFailureText(
                NodeUtil.stripVTControlCharacters(
                  cause instanceof Error ? cause.message : String(cause),
                ),
                4000,
              ),
              cause,
            }),
      ),
    );

    if (result.code !== 0) {
      const diagnostic = `${result.stderr} ${result.stdout}`;
      return yield* new SkillManagerError({
        operation: "fetch",
        reason: classifyGitCloneFailure(diagnostic),
        diagnostics: `Git clone exited with exit code ${result.code}.\n${sanitizeFailureText(NodeUtil.stripVTControlCharacters(diagnostic), 4000)}`,
      });
    }
  },
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readAuthorName(value: unknown): string | undefined {
  const direct = readOptionalTrimmedString(value);
  if (direct !== undefined) return direct;
  if (isPlainRecord(value)) {
    return readOptionalTrimmedString(value.name);
  }
  return undefined;
}

function normalizeRelativeManifestPath(rawPath: string): string | null {
  if (rawPath.length === 0 || CONTROL_CHAR_PATTERN.test(rawPath)) return null;
  let candidate = rawPath.startsWith("./") ? rawPath.slice(2) : rawPath;
  if (candidate.endsWith("/")) {
    candidate = candidate.slice(0, -1);
  }
  if (validateRelativeSkillPath(candidate, { forbidReserved: true }) !== null) {
    return null;
  }
  return candidate;
}

function parseManifestSource(
  rawSource: unknown,
  pluginRoot: string | undefined,
  manifestIsHttps: boolean,
): ParsedMarketplaceSource | null {
  if (typeof rawSource === "string") {
    if (
      rawSource.length === 0 ||
      rawSource.startsWith("-") ||
      WHITESPACE_OR_CONTROL_PATTERN.test(rawSource)
    ) {
      return null;
    }
    const lower = rawSource.toLowerCase();
    if (lower.startsWith("https://") || lower.startsWith("http://")) {
      const checked = parseHttpUrlSync(rawSource, true);
      if (!checked.ok) return null;
      if (checked.url.pathname.toLowerCase().endsWith(".zip")) {
        return isAllowedArchiveUrl(checked.url, manifestIsHttps)
          ? { kind: "archive", url: checked.url.toString() }
          : null;
      }
      const gitChecked = validateGitCloneUrlSync(rawSource);
      return gitChecked.ok ? { kind: "git", url: gitChecked.url } : null;
    }
    if (lower.startsWith("ssh://") || GIT_SCP_URL_PATTERN.test(rawSource)) {
      const gitChecked = validateGitCloneUrlSync(rawSource);
      return gitChecked.ok ? { kind: "git", url: gitChecked.url } : null;
    }
    if (URL_SCHEME_PATTERN.test(rawSource) || rawSource.includes("::")) {
      return null;
    }
    const normalized = normalizeRelativeManifestPath(rawSource);
    if (normalized === null) return null;
    if (
      pluginRoot !== undefined &&
      !rawSource.startsWith("./") &&
      normalized !== pluginRoot &&
      !normalized.startsWith(`${pluginRoot}/`)
    ) {
      const joined = normalizeRelativeManifestPath(`${pluginRoot}/${normalized}`);
      return joined === null ? null : { kind: "relative", path: joined };
    }
    return { kind: "relative", path: normalized };
  }

  if (!isPlainRecord(rawSource)) return null;
  const sourceType = readOptionalTrimmedString(rawSource.source);
  const rawRef = readOptionalTrimmedString(rawSource.ref);
  if (rawRef !== undefined && !isSafeGitRef(rawRef)) return null;

  const rawPath = readOptionalTrimmedString(rawSource.path);
  let normalizedPath: string | undefined;
  if (rawPath !== undefined) {
    const validated = normalizeRelativeManifestPath(rawPath);
    if (validated === null) return null;
    normalizedPath = validated;
  }

  if (sourceType === "github") {
    const repo = readOptionalTrimmedString(rawSource.repo);
    if (repo === undefined || !GITHUB_REPO_PATTERN.test(repo)) return null;
    const [owner, name] = repo.split("/");
    if (!owner || !name || owner === "." || owner === ".." || name === "." || name === "..") {
      return null;
    }
    const cleanName = name.endsWith(".git") ? name.slice(0, -4) : name;
    if (cleanName.length === 0) return null;
    return {
      kind: "git",
      url: `https://github.com/${owner}/${cleanName}.git`,
      ...(rawRef !== undefined ? { ref: rawRef } : {}),
      ...(normalizedPath !== undefined ? { path: normalizedPath } : {}),
    };
  }

  if (sourceType === "url" || sourceType === "git" || sourceType === "git-subdir") {
    const rawUrl = readOptionalTrimmedString(rawSource.url);
    if (rawUrl === undefined) return null;
    const lower = rawUrl.toLowerCase();
    if (lower.startsWith("https://") || lower.startsWith("http://")) {
      const checked = parseHttpUrlSync(rawUrl, true);
      if (!checked.ok) return null;
      if (checked.url.pathname.toLowerCase().endsWith(".zip") && rawRef === undefined) {
        return isAllowedArchiveUrl(checked.url, manifestIsHttps)
          ? {
              kind: "archive",
              url: checked.url.toString(),
              ...(normalizedPath !== undefined ? { path: normalizedPath } : {}),
            }
          : null;
      }
    }
    const gitChecked = validateGitCloneUrlSync(rawUrl);
    if (!gitChecked.ok) return null;
    return {
      kind: "git",
      url: gitChecked.url,
      ...(rawRef !== undefined ? { ref: rawRef } : {}),
      ...(normalizedPath !== undefined ? { path: normalizedPath } : {}),
    };
  }

  return null;
}

export const parseClaudeMarketplaceManifest = Effect.fn(
  "SkillMarketplaceArchive.parseClaudeMarketplaceManifest",
)(function* (
  raw: unknown,
  baseLocator: string,
): Effect.fn.Return<ParsedMarketplaceManifest, SkillManagerError> {
  if (!isPlainRecord(raw)) {
    return yield* invalidPackage("parse-manifest", "Marketplace manifest must be a JSON object.");
  }
  const rawPlugins = Array.isArray(raw.plugins) ? raw.plugins : undefined;
  const rawSkills = Array.isArray(raw.skills) ? raw.skills : undefined;
  if (rawPlugins === undefined && rawSkills === undefined) {
    return yield* invalidPackage(
      "parse-manifest",
      "Marketplace manifest must include a plugins or skills array.",
    );
  }

  const metadata = isPlainRecord(raw.metadata) ? raw.metadata : undefined;
  const rawPluginRoot = readOptionalTrimmedString(metadata?.pluginRoot);
  const pluginRoot =
    rawPluginRoot !== undefined
      ? (normalizeRelativeManifestPath(rawPluginRoot) ?? undefined)
      : undefined;

  const manifestIsHttps = isHttpsUrlSync(baseLocator);
  const combined = [...(rawPlugins ?? []), ...(rawSkills ?? [])];
  const entries: Array<ParsedMarketplaceEntry> = [];
  let skippedCount = 0;

  for (const item of combined) {
    if (!isPlainRecord(item)) {
      skippedCount += 1;
      continue;
    }
    const name = readOptionalTrimmedString(item.name);
    if (name === undefined || !SAFE_SKILL_NAME_PATTERN.test(name)) {
      skippedCount += 1;
      continue;
    }
    const source = parseManifestSource(item.source, pluginRoot, manifestIsHttps);
    if (source === null) {
      skippedCount += 1;
      continue;
    }
    const description = readOptionalTrimmedString(item.description) ?? "";
    const version = readOptionalTrimmedString(item.version);
    const author = readAuthorName(item.author);
    const category = readOptionalTrimmedString(item.category);
    const rawTags = Array.isArray(item.tags)
      ? item.tags
      : Array.isArray(item.keywords)
        ? item.keywords
        : undefined;
    const tags = rawTags
      ? Array.from(
          new Set(
            rawTags
              .map((entry) => readOptionalTrimmedString(entry))
              .filter((entry): entry is string => entry !== undefined),
          ),
        ).slice(0, 32)
      : undefined;

    entries.push({
      name,
      description,
      ...(version !== undefined ? { version } : {}),
      ...(author !== undefined ? { author } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(tags && tags.length > 0 ? { tags } : {}),
      source,
    });
  }

  const manifestName = readOptionalTrimmedString(raw.name);
  const manifestOwner = readAuthorName(raw.owner);
  return {
    ...(manifestName !== undefined ? { name: manifestName } : {}),
    ...(manifestOwner !== undefined ? { owner: manifestOwner } : {}),
    baseLocator,
    entries,
    skippedCount,
  };
});
