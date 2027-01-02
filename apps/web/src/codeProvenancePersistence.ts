import { gcm } from "@noble/ciphers/aes.js";
import { bytesToUtf8, managedNonce, utf8ToBytes } from "@noble/ciphers/utils.js";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";
import type { CodeProvenanceInput } from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";

/**
 * Draft citations are stored as locators and content fingerprints only. Raw excerpts, source
 * code, model summaries, titles and credentials never enter this storage.
 */
const PROVENANCE_QUOTES_STORAGE_PREFIX = "t3code:code-provenance-quotes:v1:";

export type PersistedOrigin =
  | {
      readonly kind: "segment";
      readonly start: number;
      readonly end: number;
      readonly sha: string | null;
    }
  | { readonly kind: "turn"; readonly threadId: string; readonly runId: string }
  | {
      readonly kind: "message";
      readonly threadId: string;
      readonly runId: string;
      readonly messageId: string;
    };

export type StoredProvenanceQuote = {
  readonly ownerThreadId: string;
  readonly sourceEnvironmentId: string;
  readonly sourceThreadId: string;
  /** Fingerprint of (source environment, auth session), never the session id itself. */
  readonly sourceScope: string;
  readonly repositoryPath: string | null;
  readonly cwd: string;
  readonly path: string;
  readonly startLine: number;
  readonly lineCount: number;
  readonly side: CodeProvenanceInput["side"];
  readonly version: CodeProvenanceInput["version"];
  readonly repositoryTarget?: NonNullable<CodeProvenanceInput["repositoryTarget"]>;
  readonly blob?: string;
  readonly linesDigest: string;
  readonly revision: string;
  readonly origin: PersistedOrigin;
  readonly digest: string;
};

type StoredEnvelope = {
  readonly v: 1;
  readonly quotes: ReadonlyArray<StoredProvenanceQuote>;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isString = (value: unknown, maxLength = 16_384): value is string =>
  typeof value === "string" && value.length <= maxLength;

const isPositiveInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function isStoredVersion(value: unknown): value is CodeProvenanceInput["version"] {
  if (!isObject(value)) return false;
  switch (value.kind) {
    case "workspace":
      return isString(value.fingerprint, 100);
    case "commit":
      return typeof value.sha === "string" && SHA_PATTERN.test(value.sha);
    case "working-tree":
      return true;
    case "branch-range":
      return typeof value.mergeBase === "string" && SHA_PATTERN.test(value.mergeBase);
    case "turn":
      return isString(value.threadId) && isString(value.runId);
    default:
      return false;
  }
}

function isPersistedOrigin(value: unknown): value is PersistedOrigin {
  if (!isObject(value)) return false;
  switch (value.kind) {
    case "segment":
      return (
        isPositiveInt(value.start) &&
        isPositiveInt(value.end) &&
        value.end >= value.start &&
        (value.sha === null || (typeof value.sha === "string" && SHA_PATTERN.test(value.sha)))
      );
    case "turn":
      return isString(value.threadId) && isString(value.runId);
    case "message":
      return isString(value.threadId) && isString(value.runId) && isString(value.messageId);
    default:
      return false;
  }
}

function isRepositoryTarget(
  value: unknown,
): value is NonNullable<CodeProvenanceInput["repositoryTarget"]> {
  return (
    isObject(value) &&
    isString(value.threadId) &&
    isString(value.workspaceRevisionId) &&
    isString(value.resourceId)
  );
}

function isStoredProvenanceQuote(value: unknown): value is StoredProvenanceQuote {
  if (!isObject(value)) return false;
  return (
    isString(value.ownerThreadId) &&
    isString(value.sourceEnvironmentId) &&
    isString(value.sourceThreadId) &&
    isString(value.sourceScope, 256) &&
    (value.repositoryPath === null || isString(value.repositoryPath)) &&
    isString(value.cwd) &&
    isString(value.path, 16_384) &&
    isPositiveInt(value.startLine) &&
    isPositiveInt(value.lineCount) &&
    (value.side === "file" || value.side === "old" || value.side === "new") &&
    isStoredVersion(value.version) &&
    (value.repositoryTarget === undefined || isRepositoryTarget(value.repositoryTarget)) &&
    (value.blob === undefined ||
      (typeof value.blob === "string" && /^[0-9a-f]{4,64}$/i.test(value.blob))) &&
    isString(value.linesDigest, 256) &&
    isString(value.revision, 128) &&
    isPersistedOrigin(value.origin) &&
    isString(value.digest, 256)
  );
}

export function provenanceScopeFingerprint(environmentId: string, sessionId: string): string {
  return fileContentRevision(
    JSON.stringify(["code-provenance-scope-v1", environmentId, sessionId]),
  );
}

export function provenanceLinesFingerprint(lines: ReadonlyArray<string>): string {
  return fileContentRevision(JSON.stringify(lines));
}

function provenanceQuotesStorageKey(ownerEnvironmentId: string, ownerSessionId: string): string {
  return (
    PROVENANCE_QUOTES_STORAGE_PREFIX +
    provenanceScopeFingerprint(ownerEnvironmentId, ownerSessionId)
  );
}

function originTuple(origin: PersistedOrigin): ReadonlyArray<string | number | null> {
  switch (origin.kind) {
    case "segment":
      return [origin.kind, origin.start, origin.end, origin.sha];
    case "turn":
      return [origin.kind, origin.threadId, origin.runId];
    case "message":
      return [origin.kind, origin.threadId, origin.runId, origin.messageId];
  }
}

export type ProvenanceQuoteIdentity = Pick<
  StoredProvenanceQuote,
  | "ownerThreadId"
  | "sourceEnvironmentId"
  | "sourceThreadId"
  | "cwd"
  | "path"
  | "startLine"
  | "lineCount"
  | "side"
  | "version"
  | "repositoryTarget"
  | "blob"
  | "linesDigest"
  | "revision"
  | "origin"
  | "digest"
>;

/** Stable locator hash used to match a live citation with its stored record. */
function provenanceQuoteIdentityKey(parts: ProvenanceQuoteIdentity): string {
  return fileContentRevision(
    JSON.stringify([
      parts.ownerThreadId,
      parts.sourceEnvironmentId,
      parts.sourceThreadId,
      parts.cwd,
      parts.path,
      parts.startLine,
      parts.lineCount,
      parts.side,
      parts.version,
      parts.repositoryTarget ?? null,
      parts.blob ?? null,
      parts.linesDigest,
      parts.revision,
      originTuple(parts.origin),
      parts.digest,
    ]),
  );
}

export function storedQuoteIdentityKey(record: StoredProvenanceQuote): string {
  return provenanceQuoteIdentityKey(record);
}

function getStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function decodeEnvelope(raw: string | null): StoredProvenanceQuote[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed) || parsed.v !== 1 || !Array.isArray(parsed.quotes)) return [];
    return parsed.quotes.filter(isStoredProvenanceQuote);
  } catch {
    return [];
  }
}

export function readStoredProvenanceQuotes(
  ownerEnvironmentId: string,
  ownerSessionId: string,
): StoredProvenanceQuote[] {
  const storage = getStorage();
  if (storage === null) return [];
  try {
    return decodeEnvelope(
      storage.getItem(provenanceQuotesStorageKey(ownerEnvironmentId, ownerSessionId)),
    );
  } catch {
    return [];
  }
}

/** Drops all stored locators for an owner session/environment scope. */
export function clearStoredProvenanceQuotes(
  ownerEnvironmentId: string,
  ownerSessionId: string,
): void {
  const storage = getStorage();
  if (storage === null) return;
  try {
    storage.removeItem(provenanceQuotesStorageKey(ownerEnvironmentId, ownerSessionId));
  } catch {
    // Storage unavailable: nothing persisted can be cleared.
  }
}

/** Replaces one draft thread's records in its owner's session/environment scope. */
export function writeStoredProvenanceQuotes(
  ownerEnvironmentId: string,
  ownerSessionId: string,
  ownerThreadId: string,
  quotes: ReadonlyArray<StoredProvenanceQuote>,
): void {
  const storage = getStorage();
  if (storage === null) return;
  const key = provenanceQuotesStorageKey(ownerEnvironmentId, ownerSessionId);
  try {
    const current = decodeEnvelope(storage.getItem(key)).filter(
      (record) => record.ownerThreadId !== ownerThreadId,
    );
    const next = [...current, ...quotes];
    if (next.length === 0) storage.removeItem(key);
    else
      storage.setItem(
        key,
        JSON.stringify({
          v: 1,
          quotes: next,
        } satisfies StoredEnvelope),
      );
  } catch {
    // Storage full or unavailable: keep the in-memory draft citation usable.
  }
}

// The server reissues the key only for a readable, matching turn and selection.
// Bind each ciphertext to the owner as well, without persisting either session id.
const summaryStorage = "t3code:code-provenance-summaries:v1";
const summaryCipher = managedNonce(gcm);

function storedSummaries(storage: Storage) {
  const values: unknown = JSON.parse(storage.getItem(summaryStorage) ?? "{}");
  return isObject(values) ? values : {};
}

export function storeProvenanceSummary(identity: string, key: string, summary: string) {
  try {
    const id = fileContentRevision(identity);
    const cipher = summaryCipher(Result.getOrThrow(Base64Url.decode(key)), utf8ToBytes(id));
    const entries = storedSummaries(sessionStorage);
    delete entries[id];
    entries[id] = Base64Url.encode(cipher.encrypt(utf8ToBytes(summary)));
    sessionStorage.setItem(
      summaryStorage,
      JSON.stringify(Object.fromEntries(Object.entries(entries).slice(-32))),
    );
  } catch {
    // A blocked or full cache leaves the live result available in memory.
  }
}

export function readProvenanceSummary(identity: string, key: string) {
  try {
    const id = fileContentRevision(identity);
    const entry = storedSummaries(sessionStorage)[id];
    if (typeof entry !== "string") return;
    const cipher = summaryCipher(Result.getOrThrow(Base64Url.decode(key)), utf8ToBytes(id));
    return bytesToUtf8(cipher.decrypt(Result.getOrThrow(Base64Url.decode(entry))));
  } catch {
    return undefined;
  }
}
