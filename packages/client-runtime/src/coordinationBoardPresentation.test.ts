import { BoardMemberHandle, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  boardCircuitReasonMessage,
  boardMemberStatusMessage,
  boardWakeStatusMessage,
  extractBoardInputMentions,
  formatBoardSeq,
  parseBoardBodySegments,
} from "./coordinationBoardPresentation.ts";

const handles = new Set(["coordinator", "alice", "bob"]);

describe("formatBoardSeq", () => {
  it("pads sequences to two digits and keeps longer ones intact", () => {
    expect(formatBoardSeq(1)).toBe("#01");
    expect(formatBoardSeq(12)).toBe("#12");
    expect(formatBoardSeq(100)).toBe("#100");
  });
});

describe("parseBoardBodySegments", () => {
  it("renders known member handles as mentions while preserving the body text", () => {
    const body = "Ping @alice and @unknown, then @bob.";
    const segments = parseBoardBodySegments(body, handles);
    expect(segments).toEqual([
      { kind: "text", text: "Ping " },
      { kind: "mention", handle: "alice" },
      { kind: "text", text: " and @unknown, then " },
      { kind: "mention", handle: "bob" },
      { kind: "text", text: "." },
    ]);
    expect(
      segments
        .map((segment) => (segment.kind === "text" ? segment.text : `@${segment.handle}`))
        .join(""),
    ).toBe(body);
  });

  it("ignores handle-like text inside addresses and longer tokens", () => {
    expect(
      parseBoardBodySegments(
        "mail@alice.test @alice2 @alice-x @aliceX",
        new Set(["alice", "alice-x"]),
      ),
    ).toEqual([
      { kind: "text", text: "mail@alice.test @alice2 " },
      { kind: "mention", handle: "alice-x" },
      { kind: "text", text: " @aliceX" },
    ]);
  });
});

describe("extractBoardInputMentions", () => {
  it("returns unique known handles in order and ignores unknown handles", () => {
    expect(extractBoardInputMentions("@alice @bob @alice @nobody", handles)).toEqual({
      mentions: ["alice", "bob"],
      hasForbiddenBroadcast: false,
    });
  });

  it("flags every forbidden broadcast target", () => {
    for (const token of ["@all", "@everyone", "@here", "@*"]) {
      expect(extractBoardInputMentions(`hello ${token}`, handles).hasForbiddenBroadcast).toBe(true);
    }
    expect(extractBoardInputMentions("alice@all.example", handles).hasForbiddenBroadcast).toBe(
      false,
    );
  });
});

describe("board presentation messages", () => {
  it("localizes member and wake statuses with their details", () => {
    expect(mSource(boardMemberStatusMessage("blocked_approval"))).toBe("Blocked on approval");
    expect(
      mSource(
        boardWakeStatusMessage({
          handle: BoardMemberHandle.make("bob"),
          targetEnvironmentId: EnvironmentId.make("env-1"),
          targetThreadId: ThreadId.make("thread-b"),
          status: "dispatched",
        }),
      ),
    ).toBe("Woke @bob · 0-token sleep");
    expect(
      mSource(
        boardWakeStatusMessage({
          handle: BoardMemberHandle.make("alice"),
          targetEnvironmentId: EnvironmentId.make("env-1"),
          targetThreadId: ThreadId.make("thread-a"),
          status: "blocked_permission",
          reason: "runtime_mode_limit",
        }),
      ),
    ).toContain("mode limit");
  });

  it("states the exact circuit breaker reason", () => {
    const circuit = {
      status: "open" as const,
      autoWakesInWindow: 12,
      autoWakesLimit: 12,
      pairStreakMax: 4,
      pairStreakLimit: 4,
      trippedAt: "2026-01-01T00:00:00.000Z",
      trippedReason: "pair_ping_pong",
      trippedPair: ["alice", "bob"] as const,
    };
    expect(mSource(boardCircuitReasonMessage(circuit))).toBe("@alice ↔ @bob ping-pong limit (4/4)");
    expect(
      mSource(
        boardCircuitReasonMessage({
          ...circuit,
          trippedReason: "board_rate_limit",
          trippedPair: null,
        }),
      ),
    ).toBe("Board auto-wake budget reached (12/12)");
  });
});
