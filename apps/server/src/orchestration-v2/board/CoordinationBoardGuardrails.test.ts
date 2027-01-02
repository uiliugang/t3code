import { assert, describe, it } from "@effect/vitest";
import {
  BoardMemberHandle,
  COORDINATION_BOARD_DEFAULT_GUARDRAILS,
  type CoordinationBoardGuardrails,
  isBoardBroadcastHandle,
  isBoardReservedActorHandle,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import * as Guardrails from "./CoordinationBoardGuardrails.ts";

const isMemberHandle = Schema.is(BoardMemberHandle);

const guardrails = (overrides: Partial<CoordinationBoardGuardrails> = {}) => ({
  ...COORDINATION_BOARD_DEFAULT_GUARDRAILS,
  ...overrides,
});

const entry = (
  overrides: Partial<Guardrails.WakeHistoryEntry> &
    Pick<Guardrails.WakeHistoryEntry, "fromHandle" | "toHandle">,
): Guardrails.WakeHistoryEntry => ({
  sourceEventSeq: 2,
  sequence: 0,
  atMs: 1_000,
  status: "pending",
  actorType: "agent",
  ...overrides,
});

describe("CoordinationBoardGuardrails", () => {
  it("reserves broadcast and actor handles as non-member handles", () => {
    for (const handle of ["all", "everyone", "here", "user", "system"]) {
      assert.isFalse(isMemberHandle(handle));
    }
    assert.isTrue(isMemberHandle("worker"));
    assert.isFalse(isBoardBroadcastHandle("user"));
    assert.isFalse(isBoardBroadcastHandle("system"));
    assert.isTrue(isBoardBroadcastHandle("all"));
    assert.isTrue(isBoardReservedActorHandle("user"));
    assert.isTrue(isBoardReservedActorHandle("system"));
  });

  it("normalizes guardrails by clamping to server defaults and never widening", () => {
    assert.deepStrictEqual(Guardrails.normalizeGuardrails(), {
      maxPairConsecutiveWakes: 4,
      pairWindowMinutes: 15,
      maxBoardAutoWakes: 12,
      boardWindowMinutes: 30,
      maxMessages: 200,
      targetCooldownSeconds: 10,
      maxMentionsPerPost: 3,
      maxAutoWakesPerPost: 2,
    });
    assert.deepStrictEqual(
      Guardrails.normalizeGuardrails({
        maxPairConsecutiveWakes: 99,
        pairWindowMinutes: 999,
        maxBoardAutoWakes: 999,
        boardWindowMinutes: 999,
        maxMessages: 9999,
        targetCooldownSeconds: 999,
        maxMentionsPerPost: 99,
        maxAutoWakesPerPost: 99,
      }),
      COORDINATION_BOARD_DEFAULT_GUARDRAILS,
    );
    assert.equal(
      Guardrails.normalizeGuardrails({
        maxPairConsecutiveWakes: 2,
        maxBoardAutoWakes: 5,
        maxMessages: 10,
        targetCooldownSeconds: 0,
      }).maxPairConsecutiveWakes,
      2,
    );
    assert.equal(
      Guardrails.normalizeGuardrails({ maxPairConsecutiveWakes: 0 }).maxPairConsecutiveWakes,
      1,
    );
    assert.equal(Guardrails.normalizeGuardrails({ maxMessages: 2 }).maxMessages, 10);
    assert.equal(
      Guardrails.normalizeGuardrails({ targetCooldownSeconds: -10 }).targetCooldownSeconds,
      0,
    );
  });

  it("rejects reserved broadcast handles and invalid mention syntax", () => {
    for (const handle of ["all", "everyone", "here", "*"]) {
      const result = Guardrails.validateMentions([handle], 3);
      assert.isFalse(result.ok);
      if (!result.ok) assert.equal(result.code, "broadcast_not_allowed");
    }
    const invalid = Guardrails.validateMentions(["Worker_A"], 3);
    assert.isFalse(invalid.ok);
    if (!invalid.ok) assert.equal(invalid.code, "invalid_request");

    const valid = Guardrails.validateMentions([" worker_a ", "worker_a", "worker-b"], 3);
    assert.isTrue(valid.ok);
    if (valid.ok) assert.deepStrictEqual(valid.handles, ["worker_a", "worker-b"]);

    const tooMany = Guardrails.validateMentions(["a", "b", "c", "d"], 3);
    assert.isFalse(tooMany.ok);
    if (!tooMany.ok) assert.equal(tooMany.code, "invalid_request");
  });

  it("detects explicit broadcast attempts in bodies", () => {
    assert.isTrue(Guardrails.mentionsBroadcast("please check @all"));
    assert.isTrue(Guardrails.mentionsBroadcast("hey @Everyone, sync"));
    assert.isTrue(Guardrails.mentionsBroadcast("@here status"));
    assert.isTrue(Guardrails.mentionsBroadcast("@* wake up"));
    assert.isFalse(Guardrails.mentionsBroadcast("@alliance is a team name"));
    assert.isFalse(Guardrails.mentionsBroadcast("normal message with * emphasis"));
  });

  it("computes mode ceilings and refusal reasons", () => {
    assert.deepStrictEqual(
      Guardrails.minModeCeiling(
        { runtimeMode: "auto", interactionMode: "plan" },
        { runtimeMode: "full-access", interactionMode: "default" },
      ),
      { runtimeMode: "auto", interactionMode: "plan" },
    );
    assert.deepStrictEqual(
      Guardrails.minModeCeiling(
        { runtimeMode: "full-access", interactionMode: "plan" },
        { runtimeMode: "auto", interactionMode: "default" },
      ),
      { runtimeMode: "auto", interactionMode: "plan" },
    );
    assert.equal(
      Guardrails.modeLimitRefusal(
        { runtimeMode: "full-access", interactionMode: "plan" },
        { runtimeMode: "full-access", interactionMode: "default" },
      ),
      "interaction",
    );
    assert.equal(
      Guardrails.modeLimitRefusal(
        { runtimeMode: "auto", interactionMode: "default" },
        { runtimeMode: "full-access", interactionMode: "default" },
      ),
      "runtime",
    );
    assert.equal(
      Guardrails.modeLimitRefusal(
        { runtimeMode: "full-access", interactionMode: "default" },
        { runtimeMode: "auto", interactionMode: "plan" },
      ),
      undefined,
    );
  });

  it("counts auto-wake windows and pair streaks, resetting after a human message or circuit reset", () => {
    const history = [
      entry({ fromHandle: "alice", toHandle: "bob", sourceEventSeq: 2, sequence: 0, atMs: 1_000 }),
      entry({ fromHandle: "bob", toHandle: "alice", sourceEventSeq: 3, sequence: 1, atMs: 2_000 }),
      entry({ fromHandle: "alice", toHandle: "bob", sourceEventSeq: 4, sequence: 2, atMs: 3_000 }),
      entry({
        fromHandle: "alice",
        toHandle: "carol",
        sourceEventSeq: 5,
        sequence: 3,
        atMs: 4_000,
      }),
    ];
    const windowMs = 15 * 60_000;
    assert.equal(Guardrails.autoWakesInWindow(history, 5_000, windowMs, 0), 4);
    assert.equal(
      Guardrails.pairStreakFor(history, Guardrails.pairKey("alice", "bob"), 5_000, windowMs, 0),
      0,
    );
    assert.equal(
      Guardrails.pairStreakFor(history, Guardrails.pairKey("alice", "carol"), 5_000, windowMs, 0),
      1,
    );
    assert.equal(Guardrails.maxPairStreak(history, 5_000, windowMs, 0), 3);
    assert.equal(Guardrails.autoWakesInWindow(history, 5_000, windowMs, 4), 1);
    assert.equal(
      Guardrails.pairStreakFor(history, Guardrails.pairKey("alice", "bob"), 5_000, windowMs, 4),
      0,
    );

    const withHuman = [
      ...history,
      entry({
        fromHandle: "user",
        toHandle: "alice",
        sourceEventSeq: 6,
        sequence: 4,
        atMs: 5_000,
        actorType: "user",
        status: "dispatched",
      }),
    ];
    assert.equal(Guardrails.autoWakesInWindow(withHuman, 6_000, windowMs, 6), 0);
    assert.equal(Guardrails.lastWakeAtForTarget(withHuman, "alice", 0), 5_000);
    assert.equal(Guardrails.lastWakeAtForTarget(withHuman, "alice", 6), null);
  });

  it("evaluates agent wake guardrails in priority order", () => {
    const base = {
      guardrails: guardrails({
        maxPairConsecutiveWakes: 4,
        maxBoardAutoWakes: 12,
        targetCooldownSeconds: 10,
      }),
      nowMs: 100_000,
      resetEventSeq: 0,
      circuitOpen: false,
      fromHandle: "alice",
      toHandle: "bob",
      effectiveMode: { runtimeMode: "full-access" as const, interactionMode: "default" as const },
      targetModes: { runtimeMode: "full-access" as const, interactionMode: "default" as const },
      targetAvailable: true,
    };
    assert.deepStrictEqual(Guardrails.evaluateAgentWake({ ...base, history: [] }), {
      status: "queued",
    });
    assert.deepStrictEqual(
      Guardrails.evaluateAgentWake({ ...base, history: [], circuitOpen: true }),
      { status: "blocked_ping_pong", reason: "circuit_open" },
    );
    assert.deepStrictEqual(
      Guardrails.evaluateAgentWake({
        ...base,
        history: [],
        circuitOpen: true,
        trippedReason: "board_rate_limit",
      }),
      { status: "blocked_rate_limit", reason: "circuit_open" },
    );

    const streakHistory = Array.from({ length: 4 }, (_, index) =>
      entry({
        fromHandle: "alice",
        toHandle: "bob",
        sourceEventSeq: 2 + index,
        sequence: index,
        atMs: 90_000,
      }),
    );
    const streakDecision = Guardrails.evaluateAgentWake({
      ...base,
      history: streakHistory,
    });
    assert.equal(streakDecision.status, "blocked_ping_pong");
    assert.ok("trip" in streakDecision && streakDecision.trip?.reason === "pair_ping_pong");

    const boardHistory = Array.from({ length: 12 }, (_, index) =>
      entry({
        fromHandle: `sender-${index}`,
        toHandle: `target-${index}`,
        sourceEventSeq: 2 + index,
        sequence: index,
        atMs: 90_000,
      }),
    );
    const boardDecision = Guardrails.evaluateAgentWake({
      ...base,
      history: boardHistory,
    });
    assert.equal(boardDecision.status, "blocked_rate_limit");
    assert.ok("trip" in boardDecision && boardDecision.trip?.reason === "board_rate_limit");

    const cooldownDecision = Guardrails.evaluateAgentWake({
      ...base,
      history: [
        entry({
          fromHandle: "alice",
          toHandle: "bob",
          sourceEventSeq: 2,
          atMs: 95_000,
        }),
      ],
    });
    assert.deepStrictEqual(cooldownDecision, {
      status: "blocked_cooldown",
      reason: "target_cooldown",
    });

    const offlineDecision = Guardrails.evaluateAgentWake({
      ...base,
      history: [],
      targetAvailable: false,
    });
    assert.deepStrictEqual(offlineDecision, {
      status: "blocked_offline",
      reason: "target_unavailable",
    });

    const modeDecision = Guardrails.evaluateAgentWake({
      ...base,
      history: [],
      effectiveMode: { runtimeMode: "full-access", interactionMode: "plan" },
    });
    assert.deepStrictEqual(modeDecision, {
      status: "blocked_permission",
      reason: "interaction_mode_limit",
    });
  });
});
