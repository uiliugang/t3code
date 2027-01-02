import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type CodeProvenanceInput,
  type CodeProvenanceResult,
  type ProvenanceSegment,
  type ProvenanceTurn,
} from "@t3tools/contracts";
import {
  buildCodeProvenanceCitation,
  codeProvenanceEvidenceDigest,
  formatCodeProvenanceCitationHref,
} from "@t3tools/shared/codeProvenanceCitations";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  codeProvenanceCitationEnvironmentAllowed,
  codeProvenanceCitationFromMessage,
  codeProvenanceCitationJumpTarget,
  codeProvenanceCitationKeepsLocatorAtClick,
  codeProvenanceCitationLastRemoval,
  codeProvenanceCitationSessionAllowed,
} from "./codeProvenanceCitations";

const environmentId = EnvironmentId.make("environment-a");
const threadId = ThreadId.make("thread-a");
const turnThreadId = ThreadId.make("thread-b");
const runId = RunId.make("run-2");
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
  messages: [{ id: MessageId.make("message-1"), role: "user", text: "Limit retries." }],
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

function citation(kind: "segment" | "turn", selection: Partial<CodeProvenanceInput> = {}) {
  return buildCodeProvenanceCitation({
    ref: { environmentId, threadId },
    input: { ...input, ...selection },
    revision: result.revision,
    source: kind === "turn" ? { threadId: turnThreadId, runId } : segment,
    digest: codeProvenanceEvidenceDigest(kind === "turn" ? turn : segment),
    text: "src/retry.ts L10 · new @ rev\nconst retries = 3;",
  })!;
}

function session(
  sessionId: string | undefined,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
): AuthSessionState {
  return {
    authenticated: true,
    ...(sessionId === undefined ? {} : { sessionId: AuthSessionId.make(sessionId) }),
    scopes: [...scopes],
    auth: {
      policy: "loopback-browser",
      sessionCookieName: "test",
      bootstrapMethods: [],
      sessionMethods: [],
    },
  };
}

function messageCitation(messageId = MessageId.make("message-1")) {
  return buildCodeProvenanceCitation({
    ref: { environmentId, threadId },
    input,
    revision: result.revision,
    source: { threadId: turnThreadId, runId, messageId },
    digest: codeProvenanceEvidenceDigest(turn),
    text: "src/retry.ts L10 · new @ rev\nconst retries = 3;",
  })!;
}

describe("mobile code provenance citations", () => {
  it("finds the decoded locator by the link's context id", () => {
    const built = citation("segment");
    const href = formatCodeProvenanceCitationHref(built.record.contextId);
    expect(codeProvenanceCitationFromMessage([built.record], href)).toEqual({
      contextId: built.record.contextId,
      locator: built.record.payload,
    });
    expect(built.record.payload.input.lines).toEqual([""]);
    expect(built.record.payload.input.linesDigest).toBeDefined();
    expect(JSON.stringify(built.record)).not.toContain("const retries = 3;");
    expect(codeProvenanceCitationFromMessage([], href)).toEqual({
      contextId: built.record.contextId,
      locator: null,
    });
    expect(codeProvenanceCitationFromMessage([built.record], "https://example.com")).toBeNull();
  });

  it("jumps turn citations to that turn's review and rejects stale matches", () => {
    const built = citation("turn");
    expect(codeProvenanceCitationJumpTarget(built.record.payload, result)).toEqual({
      kind: "turn-review",
      environmentId,
      threadId: turnThreadId,
      turnCount: 2,
      path: "src/retry.ts",
    });
    expect(
      codeProvenanceCitationJumpTarget(built.record.payload, { ...result, revision: "c" }),
    ).toBeNull();
    expect(
      codeProvenanceCitationJumpTarget(built.record.payload, {
        ...result,
        verifiedLines: undefined,
      }),
    ).toBeNull();
  });

  it("jumps verified message citations to the exact original message, not another turn", () => {
    const built = messageCitation();
    expect(built.record.payload.source).toMatchObject({
      kind: "turn",
      threadId: turnThreadId,
      runId,
      messageId: MessageId.make("message-1"),
    });
    expect(codeProvenanceCitationJumpTarget(built.record.payload, result)).toEqual({
      kind: "message",
      environmentId,
      threadId: turnThreadId,
      messageId: MessageId.make("message-1"),
    });
    expect(
      codeProvenanceCitationJumpTarget(
        messageCitation(MessageId.make("missing")).record.payload,
        result,
      ),
    ).toBeNull();
    expect(
      codeProvenanceCitationJumpTarget(built.record.payload, {
        ...result,
        turns: [{ ...turn, messages: [] }],
      }),
    ).toBeNull();
  });

  it("opens the current verified workspace file, never an unverified historical side", () => {
    expect(codeProvenanceCitationJumpTarget(citation("segment").record.payload, result)).toEqual({
      kind: "file",
      environmentId,
      threadId,
      path: "src/retry.ts",
      line: 10,
    });
    expect(
      codeProvenanceCitationJumpTarget(
        citation("segment", { version: { kind: "commit", sha: "a".repeat(40) } }).record.payload,
        result,
      ),
    ).toBeNull();
    expect(
      codeProvenanceCitationJumpTarget(
        citation("segment", {
          version: { kind: "branch-range", mergeBase: "d".repeat(40) },
          side: "old",
        }).record.payload,
        result,
      ),
    ).toBeNull();
  });

  it("re-checks removal of every thread the locator can refer to", () => {
    const built = citation("turn").record.payload;
    const removedAt = new Map([
      [threadId, 3],
      [turnThreadId, 5],
    ]);
    expect(codeProvenanceCitationLastRemoval(built, { removedAt })).toBe(5);
    expect(codeProvenanceCitationLastRemoval(built, { removedAt: new Map() })).toBe(0);
  });

  it("only allows a settled session with the required scopes at click time", () => {
    const locator = citation("turn").record.payload;
    const ready = AsyncResult.success(
      session("session-a", [AuthFilesystemReadScope, AuthOrchestrationReadScope]),
    );
    expect(codeProvenanceCitationSessionAllowed(locator, ready)).toBe(true);
    expect(codeProvenanceCitationSessionAllowed(locator, AsyncResult.waiting(ready))).toBe(false);
    expect(
      codeProvenanceCitationSessionAllowed(
        locator,
        AsyncResult.success(session("session-a", [AuthFilesystemReadScope])),
      ),
    ).toBe(false);
    expect(
      codeProvenanceCitationSessionAllowed(
        locator,
        AsyncResult.success(
          session(undefined, [AuthFilesystemReadScope, AuthOrchestrationReadScope]),
        ),
      ),
    ).toBe(false);
  });

  it("keeps the locator through a temporary session failure but denies revoked scopes", () => {
    const locator = citation("turn").record.payload;
    const allowed = AsyncResult.success(
      session("session-a", [AuthFilesystemReadScope, AuthOrchestrationReadScope]),
    );
    expect(
      codeProvenanceCitationKeepsLocatorAtClick(
        locator,
        AsyncResult.failure(Cause.fail(new Error("offline"))),
      ),
    ).toBe(true);
    expect(codeProvenanceCitationKeepsLocatorAtClick(locator, AsyncResult.waiting(allowed))).toBe(
      true,
    );
    expect(codeProvenanceCitationKeepsLocatorAtClick(locator, allowed)).toBe(true);
    expect(
      codeProvenanceCitationKeepsLocatorAtClick(
        locator,
        AsyncResult.success(session("session-a", [AuthFilesystemReadScope])),
      ),
    ).toBe(false);
    expect(
      codeProvenanceCitationKeepsLocatorAtClick(
        locator,
        AsyncResult.success(session(undefined, [AuthFilesystemReadScope])),
      ),
    ).toBe(false);
  });

  it("permits only the message environment or one it links to", () => {
    const locator = citation("segment").record.payload;
    const other = EnvironmentId.make("environment-b");
    expect(codeProvenanceCitationEnvironmentAllowed(locator, environmentId, new Map())).toBe(true);
    expect(codeProvenanceCitationEnvironmentAllowed(locator, other, new Map())).toBe(false);
    expect(
      codeProvenanceCitationEnvironmentAllowed(
        locator,
        other,
        new Map([[environmentId, "Linked machine"]]),
      ),
    ).toBe(true);
  });
});
