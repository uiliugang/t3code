import {
  COMPOSER_CONTEXT_LABEL_MAX_CHARS,
  CodeProvenanceInput,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  type CodeProvenanceResult,
  type ComposerContextRecord,
  type ProvenanceSegment,
  type ProvenanceTurn,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { fileContentRevision } from "./fileContentRevision.ts";

export const CODE_PROVENANCE_CONTEXT_KIND = "code-provenance";
export const CODE_PROVENANCE_CITATION_PROTOCOL = "t3-provenance";
const CITATION_HREF_PREFIX = `${CODE_PROVENANCE_CITATION_PROTOCOL}://v1/`;
const CONTEXT_ID_PATTERN = /^[a-z0-9_-]{1,128}$/i;
const MAX_PAYLOAD_CHARS = 64_000;
const ProvenanceSha = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));

const SegmentSource = Schema.Struct({
  kind: Schema.Literal("segment"),
  start: Schema.Int,
  end: Schema.Int,
  sha: Schema.NullOr(ProvenanceSha),
});
const TurnSource = Schema.Struct({
  kind: Schema.Literal("turn"),
  threadId: ThreadId,
  runId: RunId,
  // Present when the quote came from a specific message, so readers can verify and jump to it.
  messageId: Schema.optionalKey(MessageId),
});
const CitationSource = Schema.Union([SegmentSource, TurnSource]);
export type CodeProvenanceCitationSource = typeof CitationSource.Type;

/**
 * What a sent message needs to find and re-check a quoted code source. It deliberately carries no
 * auth session, token or other private client field: every reader re-checks the current account's
 * access on the source environment, and verifies the source against the server before showing it.
 */
export const CodeProvenanceCitationLocator = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  input: CodeProvenanceInput,
  revision: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  digest: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  source: CitationSource,
});
export type CodeProvenanceCitationLocator = typeof CodeProvenanceCitationLocator.Type;

export interface CodeProvenanceCitationRecord {
  readonly version: 1;
  readonly contextId: ComposerContextId;
  readonly label: string;
  readonly kind: typeof CODE_PROVENANCE_CONTEXT_KIND;
  readonly payload: CodeProvenanceCitationLocator;
}

const decodeLocator = Schema.decodeUnknownOption(CodeProvenanceCitationLocator);

export function codeProvenanceEvidenceDigest(value: ProvenanceTurn | ProvenanceSegment): string {
  return fileContentRevision(JSON.stringify(value));
}

/** Fingerprint of the selected code lines; a locator stores this instead of the line text. */
export function codeProvenanceLinesDigest(lines: ReadonlyArray<string>): string {
  return fileContentRevision(JSON.stringify(lines));
}

export function codeProvenanceCitationRequiresHistory(locator: CodeProvenanceCitationLocator) {
  return locator.source.kind === "turn" || locator.input.version.kind === "turn";
}

export function codeProvenanceCitationAccessAllowed(
  locator: CodeProvenanceCitationLocator,
  access: {
    readonly sessionId: string | null;
    readonly filesRead: boolean;
    readonly historyRead: boolean;
  },
): boolean {
  return (
    access.sessionId !== null &&
    access.filesRead &&
    (!codeProvenanceCitationRequiresHistory(locator) || access.historyRead)
  );
}

/**
 * Returns the server-verified lines only when they cover the locator's complete line range and
 * match its selected-lines digest. Results from older servers omit `verifiedLines` and fail closed.
 */
export function codeProvenanceCitationVerifiedLines(
  locator: CodeProvenanceCitationLocator,
  result: CodeProvenanceResult,
): ReadonlyArray<string> | null {
  const digest = locator.input.linesDigest;
  const lines = result.verifiedLines;
  if (digest === undefined || lines === undefined) return null;
  if (lines.length !== locator.input.lines.length) return null;
  if (fileContentRevision(JSON.stringify(lines)) !== digest) return null;
  return lines;
}

export function codeProvenanceCitationMatches(
  locator: CodeProvenanceCitationLocator,
  result: CodeProvenanceResult,
): boolean {
  if (result.stale || result.revision !== locator.revision) return false;
  if (codeProvenanceCitationVerifiedLines(locator, result) === null) return false;
  const source = locator.source;
  if (source.kind === "turn") {
    return result.turns.some(
      (turn) =>
        turn.runId === source.runId &&
        turn.threadId === source.threadId &&
        codeProvenanceEvidenceDigest(turn) === locator.digest &&
        (source.messageId === undefined ||
          turn.messages.some((message) => message.id === source.messageId)),
    );
  }
  return result.segments.some(
    (segment) => codeProvenanceEvidenceDigest(segment) === locator.digest,
  );
}

export function formatCodeProvenanceCitationHref(contextId: ComposerContextId): string {
  return `${CITATION_HREF_PREFIX}${contextId}`;
}

export function parseCodeProvenanceCitationHref(href: string): ComposerContextId | null {
  if (!href.startsWith(CITATION_HREF_PREFIX)) return null;
  const contextId = href.slice(CITATION_HREF_PREFIX.length);
  return CONTEXT_ID_PATTERN.test(contextId) ? (contextId as ComposerContextId) : null;
}

const LOCATOR_KEYS = new Set([
  "version",
  "environmentId",
  "threadId",
  "input",
  "revision",
  "digest",
  "source",
]);

export function parseCodeProvenanceCitationPayload(
  payload: unknown,
): CodeProvenanceCitationLocator | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  if (Object.keys(payload).some((key) => !LOCATOR_KEYS.has(key))) return null;
  return Option.getOrNull(decodeLocator(payload));
}

export function codeProvenanceCitationLocator(
  record: ComposerContextRecord | undefined,
): CodeProvenanceCitationLocator | null {
  if (
    record === undefined ||
    record.kind !== CODE_PROVENANCE_CONTEXT_KIND ||
    !("payload" in record)
  ) {
    return null;
  }
  return parseCodeProvenanceCitationPayload(record.payload);
}

function boundedLabel(value: string, fallback: string) {
  const cleaned =
    value
      .replace(/[[\]\\\r\n]/g, " ")
      .replace(/\s+/g, " ")
      .trim() || fallback;
  if (cleaned.length <= COMPOSER_CONTEXT_LABEL_MAX_CHARS) return cleaned;
  let end = 0;
  for (const character of cleaned) {
    if (end + character.length > COMPOSER_CONTEXT_LABEL_MAX_CHARS) break;
    end += character.length;
  }
  return cleaned.slice(0, end).trimEnd() || fallback;
}

function citationContextId(seed: string): ComposerContextId {
  const hash = fileContentRevision(seed).split(":")[1]!.slice(0, 32);
  return ComposerContextId.make(`${CODE_PROVENANCE_CONTEXT_KIND}_${hash}`);
}

function toCitationSource(
  source:
    | ProvenanceSegment
    | (Pick<ProvenanceTurn, "runId" | "threadId"> & {
        readonly messageId?: MessageId;
      }),
): CodeProvenanceCitationSource {
  return "runId" in source
    ? {
        kind: "turn",
        threadId: source.threadId,
        runId: source.runId,
        ...(source.messageId === undefined ? {} : { messageId: source.messageId }),
      }
    : { kind: "segment", start: source.start, end: source.end, sha: source.sha };
}

/**
 * Turns the selected lines into equal-length empty placeholders plus a digest locator, so the
 * message context never carries the source text itself.
 */
function toCitationInput(input: CodeProvenanceInput): CodeProvenanceInput {
  return {
    ...input,
    lines: input.lines.map(() => ""),
    linesDigest: input.linesDigest ?? codeProvenanceLinesDigest(input.lines),
  };
}

/**
 * Builds the unknown-context record that old clients preserve untouched and the provenance link
 * that old clients render as a readable label. The link only names the record id; the locator
 * stays in the payload.
 */
export function buildCodeProvenanceCitation(input: {
  readonly ref: Pick<ScopedThreadRef, "environmentId" | "threadId">;
  readonly input: CodeProvenanceInput;
  readonly revision: string;
  readonly source:
    | ProvenanceSegment
    | (Pick<ProvenanceTurn, "runId" | "threadId"> & { readonly messageId?: MessageId });
  readonly digest: string;
  readonly text: string;
}): {
  readonly record: CodeProvenanceCitationRecord;
  readonly text: string;
} | null {
  const payload = Option.getOrNull(
    decodeLocator({
      version: 1,
      environmentId: input.ref.environmentId,
      threadId: input.ref.threadId,
      input: toCitationInput(input.input),
      revision: input.revision,
      digest: input.digest,
      source: toCitationSource(input.source),
    }),
  );
  if (payload === null || JSON.stringify(payload).length > MAX_PAYLOAD_CHARS) return null;
  const newline = input.text.indexOf("\n");
  const header = newline === -1 ? input.text : input.text.slice(0, newline);
  const body = newline === -1 ? "" : input.text.slice(newline + 1);
  const fallback = `${input.input.path} · L${input.input.startLine}`;
  const label = boundedLabel(header, boundedLabel(fallback, "code-provenance"));
  const contextId = citationContextId(
    JSON.stringify([
      payload.environmentId,
      payload.threadId,
      payload.input.cwd,
      payload.input.path,
      payload.input.startLine,
      payload.input.linesDigest,
      payload.input.side,
      payload.input.version,
      payload.revision,
      payload.digest,
      payload.source,
    ]),
  );
  const link = `[${label}](${formatCodeProvenanceCitationHref(contextId)})`;
  return {
    record: {
      version: 1,
      contextId,
      label,
      kind: CODE_PROVENANCE_CONTEXT_KIND,
      payload,
    },
    text: body ? `${link}\n${body}` : link,
  };
}

export interface CodeProvenanceCitationQuote {
  readonly ref: Pick<ScopedThreadRef, "environmentId" | "threadId">;
  readonly input: CodeProvenanceInput;
  readonly revision: string;
  readonly source:
    | ProvenanceSegment
    | (Pick<ProvenanceTurn, "runId" | "threadId"> & { readonly messageId?: MessageId });
  readonly digest: string;
  readonly text: string;
}

/**
 * Converts queued quotes into message text and at most `maxRecords` context records. A quote
 * whose record cannot fit or verify falls back to its original readable text.
 */
export function buildCodeProvenanceCitationMessages(
  quotes: ReadonlyArray<CodeProvenanceCitationQuote>,
  maxRecords: number,
): {
  readonly texts: ReadonlyArray<string>;
  readonly records: ReadonlyArray<CodeProvenanceCitationRecord>;
} {
  const limit = Math.max(0, maxRecords);
  const texts: string[] = [];
  const records: CodeProvenanceCitationRecord[] = [];
  const seen = new Set<string>();
  for (const quote of quotes) {
    const built = buildCodeProvenanceCitation(quote);
    if (built === null) {
      texts.push(quote.text);
      continue;
    }
    if (seen.has(built.record.contextId)) {
      texts.push(built.text);
      continue;
    }
    if (records.length >= limit) {
      texts.push(quote.text);
      continue;
    }
    seen.add(built.record.contextId);
    records.push(built.record);
    texts.push(built.text);
  }
  return { texts, records };
}

const PROVENANCE_LINK = new RegExp(
  String.raw`\[([^\[\]\\\r\n]{0,${COMPOSER_CONTEXT_LABEL_MAX_CHARS}})\]\(${CITATION_HREF_PREFIX}[a-z0-9_-]{1,128}\)`,
  "gi",
);

/** Readable form for providers, titles and previews: the link keeps only its visible label. */
export function codeProvenanceCitationsToPlainText(text: string): string {
  if (!text.includes(`${CODE_PROVENANCE_CITATION_PROTOCOL}://`)) return text;
  return text.replace(PROVENANCE_LINK, (_source, label: string) => label);
}
