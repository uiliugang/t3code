import {
  EnvironmentId,
  MessageId,
  OrchestrationMessageContext,
  RunId,
  ThreadId,
  type CodeProvenanceInput,
  type CodeProvenanceResult,
  type ProvenanceSegment,
  type ProvenanceTurn,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { expandAssistantCitationsForProvider } from "./assistantCitations.ts";
import { fileContentRevision } from "./fileContentRevision.ts";
import {
  buildCodeProvenanceCitation,
  buildCodeProvenanceCitationMessages,
  codeProvenanceCitationAccessAllowed,
  codeProvenanceCitationLocator,
  codeProvenanceCitationMatches,
  codeProvenanceCitationRequiresHistory,
  codeProvenanceCitationVerifiedLines,
  codeProvenanceCitationsToPlainText,
  codeProvenanceEvidenceDigest,
  parseCodeProvenanceCitationHref,
  parseCodeProvenanceCitationPayload,
} from "./codeProvenanceCitations.ts";

const decodeContext = Schema.decodeUnknownOption(OrchestrationMessageContext);
const encodeContext = Schema.encodeUnknownSync(Schema.toCodecJson(OrchestrationMessageContext));

const environmentId = EnvironmentId.make("environment-a");
const threadId = ThreadId.make("thread-a");
const runId = RunId.make("run-2");
const turnThreadId = ThreadId.make("thread-b");

const input: CodeProvenanceInput = {
  cwd: "/repo/a",
  path: "src/retry.ts",
  startLine: 10,
  lines: ["const retries = 3;"],
  side: "file",
  version: { kind: "workspace", fingerprint: "1:abc" },
};

const segment: ProvenanceSegment = {
  start: 10,
  end: 10,
  sha: "a".repeat(40),
  author: "Dev",
  time: 1_700_000_000,
  title: "Limit retries",
};

const turn: ProvenanceTurn = {
  threadId: turnThreadId,
  runId,
  ordinal: 2,
  title: "Retry discussion",
  lines: [10],
  patch: "@@ -9,1 +10,1 @@\n-const retries = 5;\n+const retries = 3;",
  messages: [{ id: MessageId.make("message-1"), role: "user", text: "Use at most 3 retries." }],
};

const result: CodeProvenanceResult = {
  root: "/repo/a",
  revision: "b".repeat(40),
  stale: false,
  incomplete: false,
  segments: [segment],
  turns: [turn],
  verifiedLines: ["const retries = 3;"],
};

function buildSegmentCitation() {
  return buildCodeProvenanceCitation({
    ref: { environmentId, threadId },
    input,
    revision: result.revision,
    source: segment,
    digest: codeProvenanceEvidenceDigest(segment),
    text: "src/retry.ts L10 · new @ rev\nconst retries = 3;",
  })!;
}

function buildTurnCitation() {
  return buildCodeProvenanceCitation({
    ref: { environmentId, threadId },
    input,
    revision: result.revision,
    source: { threadId: turnThreadId, runId },
    digest: codeProvenanceEvidenceDigest(turn),
    text: "Candidate · Retry discussion · Turn 2 · L10\n+const retries = 3;",
  })!;
}

function buildMessageCitation(messageId = MessageId.make("message-1")) {
  return buildCodeProvenanceCitation({
    ref: { environmentId, threadId },
    input,
    revision: result.revision,
    source: { threadId: turnThreadId, runId, messageId },
    digest: codeProvenanceEvidenceDigest(turn),
    text: "Candidate · Retry discussion · Turn 2 · L10\nLimit retries.",
  })!;
}

describe("code provenance citations", () => {
  it("builds a locator without private auth fields and a readable markdown label", () => {
    const built = buildSegmentCitation();
    const href = built.text.slice(built.text.indexOf("](") + 2, built.text.indexOf(")"));
    expect(parseCodeProvenanceCitationHref(href)).toBe(built.record.contextId);
    expect(built.text).toContain("[src/retry.ts L10 · new @ rev]");
    expect(built.text.endsWith("\nconst retries = 3;")).toBe(true);
    expect(built.record.kind).toBe("code-provenance");
    expect(built.record.label).toBe("src/retry.ts L10 · new @ rev");
    expect(built.record.payload).not.toHaveProperty("session");
    expect(built.record.payload).not.toHaveProperty("owner");
    expect(built.record.payload.input.lines).toEqual([""]);
    expect(built.record.payload.input.linesDigest).toBe(
      fileContentRevision(JSON.stringify(input.lines)),
    );
    expect(built.record.payload.source).toEqual({
      kind: "segment",
      start: segment.start,
      end: segment.end,
      sha: segment.sha,
    });
    expect(built.record.payload.source).not.toHaveProperty("author");
    expect(built.record.payload.source).not.toHaveProperty("title");
    expect(built.record.payload.source).not.toHaveProperty("time");
    const serialized = JSON.stringify(built.record);
    expect(serialized).not.toContain("const retries = 3;");
    expect(serialized).not.toContain("Dev");
    expect(serialized).not.toContain("Limit retries");
    expect(serialized.length).toBeLessThan(8_000);
  });

  it("keeps an unknown-context envelope old clients preserve and new clients decode", () => {
    const built = buildSegmentCitation();
    const decoded = Option.getOrThrow(decodeContext({ version: 1, records: [built.record] }));
    expect(decoded.records).toHaveLength(1);
    const record = decoded.records[0]!;
    expect(record.kind).toBe("code-provenance");
    expect(codeProvenanceCitationLocator(record)).toEqual(built.record.payload);
    const wire = encodeContext(decoded);
    const roundTripped = Option.getOrThrow(decodeContext(wire));
    expect(codeProvenanceCitationLocator(roundTripped.records[0])).toEqual(built.record.payload);
  });

  it("round-trips strict payloads and rejects malformed or extended ones", () => {
    const built = buildTurnCitation();
    expect(parseCodeProvenanceCitationPayload(built.record.payload)).toEqual(built.record.payload);
    expect(
      parseCodeProvenanceCitationPayload({ ...built.record.payload, session: "private" }),
    ).toBeNull();
    expect(parseCodeProvenanceCitationPayload({ version: 2 })).toBeNull();
    expect(parseCodeProvenanceCitationHref("t3-provenance://v2/ctx")).toBeNull();
    expect(parseCodeProvenanceCitationHref("t3-provenance://v1/bad/id")).toBeNull();
  });

  it("carries a verifiable original message id for message citations", () => {
    const built = buildMessageCitation();
    expect(built.record.payload.source).toEqual({
      kind: "turn",
      threadId: turnThreadId,
      runId,
      messageId: MessageId.make("message-1"),
    });
    expect(parseCodeProvenanceCitationPayload(built.record.payload)).toEqual(built.record.payload);
    expect(codeProvenanceCitationMatches(built.record.payload, result)).toBe(true);
    expect(
      codeProvenanceCitationMatches(
        buildMessageCitation(MessageId.make("missing")).record.payload,
        result,
      ),
    ).toBe(false);
    expect(
      codeProvenanceCitationMatches(buildMessageCitation().record.payload, {
        ...result,
        turns: [{ ...turn, messages: [] }],
      }),
    ).toBe(false);
  });

  it("matches only the verified revision, range, lines digest and evidence digest", () => {
    const segmentCitation = buildSegmentCitation();
    const turnCitation = buildTurnCitation();
    expect(codeProvenanceCitationMatches(segmentCitation.record.payload, result)).toBe(true);
    expect(codeProvenanceCitationMatches(turnCitation.record.payload, result)).toBe(true);
    expect(codeProvenanceCitationVerifiedLines(segmentCitation.record.payload, result)).toEqual([
      "const retries = 3;",
    ]);
    expect(
      codeProvenanceCitationMatches(segmentCitation.record.payload, {
        ...result,
        stale: true,
      }),
    ).toBe(false);
    expect(
      codeProvenanceCitationMatches(segmentCitation.record.payload, {
        ...result,
        revision: "c".repeat(40),
      }),
    ).toBe(false);
    expect(
      codeProvenanceCitationMatches(turnCitation.record.payload, {
        ...result,
        turns: [{ ...turn, patch: "changed" }],
      }),
    ).toBe(false);
    // Older servers omit verifiedLines, so citations fail closed.
    const withoutVerifiedLines: CodeProvenanceResult = {
      root: result.root,
      revision: result.revision,
      stale: result.stale,
      incomplete: result.incomplete,
      segments: result.segments,
      turns: result.turns,
    };
    expect(
      codeProvenanceCitationMatches(segmentCitation.record.payload, withoutVerifiedLines),
    ).toBe(false);
    expect(
      codeProvenanceCitationVerifiedLines(segmentCitation.record.payload, withoutVerifiedLines),
    ).toBeNull();
    // Verification stays bound to the complete line range and its fingerprint.
    expect(
      codeProvenanceCitationMatches(segmentCitation.record.payload, {
        ...result,
        verifiedLines: ["const retries = 3;", "extra"],
      }),
    ).toBe(false);
    expect(
      codeProvenanceCitationMatches(segmentCitation.record.payload, {
        ...result,
        verifiedLines: ["const retries = 5;"],
      }),
    ).toBe(false);
  });

  it("requires history access only for turn-backed sources", () => {
    const segmentCitation = buildSegmentCitation().record.payload;
    const turnCitation = buildTurnCitation().record.payload;
    expect(codeProvenanceCitationRequiresHistory(segmentCitation)).toBe(false);
    expect(codeProvenanceCitationRequiresHistory(turnCitation)).toBe(true);
    expect(
      codeProvenanceCitationAccessAllowed(segmentCitation, {
        sessionId: "session",
        filesRead: true,
        historyRead: false,
      }),
    ).toBe(true);
    expect(
      codeProvenanceCitationAccessAllowed(turnCitation, {
        sessionId: "session",
        filesRead: true,
        historyRead: false,
      }),
    ).toBe(false);
    expect(
      codeProvenanceCitationAccessAllowed(turnCitation, {
        sessionId: null,
        filesRead: true,
        historyRead: true,
      }),
    ).toBe(false);
  });

  it("gives providers and previews the visible label instead of the locator link", () => {
    const built = buildSegmentCitation();
    expect(codeProvenanceCitationsToPlainText(built.text)).toBe(
      "src/retry.ts L10 · new @ rev\nconst retries = 3;",
    );
    expect(expandAssistantCitationsForProvider(built.text)).toBe(
      "src/retry.ts L10 · new @ rev\nconst retries = 3;",
    );
    const malformed = "[label](t3-provenance://v1/not valid)";
    expect(codeProvenanceCitationsToPlainText(malformed)).toBe(malformed);
  });

  it("falls back to plain text when the record budget is exhausted and shares duplicate records", () => {
    const quote = {
      ref: { environmentId, threadId },
      input,
      revision: result.revision,
      source: segment,
      digest: codeProvenanceEvidenceDigest(segment),
      text: "src/retry.ts L10 · new @ rev\nconst retries = 3;",
    };
    const second = {
      ...quote,
      input: { ...input, startLine: 11 },
      digest: codeProvenanceEvidenceDigest({ ...segment, start: 11, end: 11 }),
      text: "src/retry.ts L11 · new @ rev\nreturn retries;",
    };
    const built = buildCodeProvenanceCitationMessages([quote, quote, second], 1);
    expect(built.records).toHaveLength(1);
    expect(built.texts[0]).toContain("t3-provenance://v1/");
    expect(built.texts[1]).toBe(built.texts[0]);
    expect(built.texts[2]).toBe(second.text);
  });

  it("keeps large selections as empty placeholders plus a digest instead of source text", () => {
    const lines = Array.from({ length: 100 }, () => "x".repeat(4096));
    const built = buildCodeProvenanceCitation({
      ref: { environmentId, threadId },
      input: { ...input, lines },
      revision: result.revision,
      source: segment,
      digest: codeProvenanceEvidenceDigest(segment),
      text: "src/retry.ts L10\nbig",
    });
    expect(built).not.toBeNull();
    expect(built!.record.payload.input.lines).toEqual(Array.from({ length: 100 }, () => ""));
    expect(built!.record.payload.input.linesDigest).toBe(
      fileContentRevision(JSON.stringify(lines)),
    );
    expect(JSON.stringify(built!.record)).not.toContain("x".repeat(64));
    expect(JSON.stringify(built!.record).length).toBeLessThan(2_000);
  });
});
