import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  contextUsagePercent,
  contractLinePreview,
  countOpenCircuits,
  countWatchdogAttention,
  formatRecoveryCount,
  formatTokenCount,
  formatTokenUsage,
  parseLaneContract,
  rankInboxItems,
  rankWatchdogTargets,
  watchdogHealthRank,
  watchdogTone,
  withBotTarget,
} from "./botSuperAgent.logic";

const target = (
  overrides: Partial<Parameters<typeof rankWatchdogTargets>[0][number]> = {},
): Parameters<typeof rankWatchdogTargets>[0][number] =>
  ({
    threadId: ThreadId.make("thread"),
    title: "Thread",
    targetKind: "supervised_thread",
    healthStatus: "healthy",
    circuitState: "closed",
    faultKind: null,
    recoveryCount: 0,
    maxRecoveryAttempts: 3,
    lastErrorFingerprint: null,
    lastErrorSummary: null,
    nextRetryAt: null,
    mutedUntil: null,
    lastCheckedAt: null,
    lastRecoveredAt: null,
    lanePath: null,
    confirmationReason: null,
    ...overrides,
  }) as Parameters<typeof rankWatchdogTargets>[0][number];

describe("token formatting", () => {
  it("formats compact counts", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(912)).toBe("912");
    expect(formatTokenCount(18_400)).toBe("18.4k");
    expect(formatTokenCount(200_000)).toBe("200k");
    expect(formatTokenCount(1_250_000)).toBe("1.3M");
    expect(formatTokenCount(null)).toBe("—");
    expect(formatTokenCount(Number.NaN)).toBe("—");
  });

  it("formats a usage pair", () => {
    expect(formatTokenUsage(18_400, 200_000)).toBe("18.4k / 200k");
    expect(formatTokenUsage(null, 200_000)).toBe("0 / 200k");
    expect(formatTokenUsage(18_400, null)).toBe("18.4k");
    expect(formatTokenUsage(null, null)).toBe("—");
  });

  it("clamps context usage percent", () => {
    expect(contextUsagePercent(50, 200)).toBe(25);
    expect(contextUsagePercent(500, 200)).toBe(100);
    expect(contextUsagePercent(-10, 200)).toBe(0);
    expect(contextUsagePercent(10, 0)).toBe(0);
    expect(contextUsagePercent(null, 200)).toBe(0);
  });
});

describe("lane contract parsing", () => {
  it("extracts summary fields", () => {
    const summary = parseLaneContract(
      [
        "# Bot Lane: Fix the build",
        "",
        "- Thread ID: t1",
        "- Lane Thread ID: bot:lane:t1",
        "- Branch: feat/build",
        "- Status: running",
        "",
        "## Goal",
        "",
        "Make CI green.",
        "",
        "## User Constraints",
        "",
        "- Do not touch main.",
        "",
        "## Watchdog State",
        "",
        "- Health: healthy",
        "",
      ].join("\n"),
    );
    expect(summary).toEqual({
      title: "Fix the build",
      branch: "feat/build",
      goal: "Make CI green.",
      userConstraints: "- Do not touch main.",
      watchdogState: "- Health: healthy",
    });
  });

  it("returns nulls for empty sections and missing content", () => {
    expect(parseLaneContract(null).goal).toBeNull();
    const summary = parseLaneContract("## Goal\n\n(none)\n\n## User Constraints\n\n- (none)\n");
    expect(summary.goal).toBeNull();
    expect(summary.userConstraints).toBeNull();
    expect(summary.branch).toBeNull();
  });

  it("previews the first meaningful line without a list marker", () => {
    expect(contractLinePreview("\n- Initial prompt: make CI green\nSecond line")).toBe(
      "Initial prompt: make CI green",
    );
    expect(contractLinePreview("* status: running\n")).toBe("status: running");
    expect(contractLinePreview("  \n\nplain sentence")).toBe("plain sentence");
    expect(contractLinePreview("   ")).toBeNull();
    expect(contractLinePreview(null)).toBeNull();
  });
});

describe("watchdog ordering", () => {
  it("maps health to tones", () => {
    expect(watchdogTone("circuit_open")).toBe("danger");
    expect(watchdogTone("stalled")).toBe("danger");
    expect(watchdogTone("degraded")).toBe("attention");
    expect(watchdogTone("awaiting_confirmation")).toBe("attention");
    expect(watchdogTone("muted")).toBe("muted");
    expect(watchdogTone("healthy")).toBe("healthy");
  });

  it("ranks attention states before healthy ones", () => {
    expect(watchdogHealthRank("circuit_open")).toBeLessThan(watchdogHealthRank("healthy"));
    expect(watchdogHealthRank("awaiting_confirmation")).toBeLessThan(watchdogHealthRank("stalled"));
  });

  it("puts the Bot router first and urgent targets before calm ones", () => {
    const ranked = rankWatchdogTargets([
      target({ title: "Calm", healthStatus: "healthy" }),
      target({ title: "Stalled", healthStatus: "stalled" }),
      target({ title: "Bot", targetKind: "bot_router", healthStatus: "healthy" }),
    ]);
    expect(ranked.map((item) => item.title)).toEqual(["Bot", "Stalled", "Calm"]);
  });

  it("counts attention and open circuits", () => {
    const targets = [
      target({ healthStatus: "circuit_open", circuitState: "open" }),
      target({ healthStatus: "stalled" }),
      target({ healthStatus: "healthy" }),
      target({ healthStatus: "muted" }),
    ];
    expect(countWatchdogAttention(targets)).toBe(2);
    expect(countOpenCircuits(targets)).toBe(1);
    expect(formatRecoveryCount(2, 3)).toBe("2/3");
  });

  it("counts the Bot self-check target alongside supervised targets", () => {
    const botTarget = target({ title: "Bot", targetKind: "bot_router", healthStatus: "stalled" });
    const supervised = [target({ healthStatus: "healthy" })];
    const all = withBotTarget(botTarget, supervised);

    expect(all).toHaveLength(2);
    expect(countWatchdogAttention(all)).toBe(1);
    expect(countOpenCircuits(all)).toBe(0);
    // No Bot target leaves the supervised list untouched.
    expect(withBotTarget(null, supervised)).toBe(supervised);
  });

  it("ranks inbox items and drops resolved ones", () => {
    const items = [
      {
        id: "a",
        kind: "mention" as const,
        targetThreadId: ThreadId.make("t"),
        targetTitle: "T",
        laneThreadId: null,
        summary: "mention",
        detail: null,
        requestId: null,
        createdAt: "2026-01-01T00:00:00Z",
        resolvedAt: null,
      },
      {
        id: "b",
        kind: "watchdog_circuit_open" as const,
        targetThreadId: ThreadId.make("t"),
        targetTitle: "T",
        laneThreadId: null,
        summary: "circuit",
        detail: null,
        requestId: null,
        createdAt: "2026-01-01T00:00:00Z",
        resolvedAt: null,
      },
      {
        id: "c",
        kind: "approval" as const,
        targetThreadId: ThreadId.make("t"),
        targetTitle: "T",
        laneThreadId: null,
        summary: "approval",
        detail: null,
        requestId: null,
        createdAt: "2026-01-01T00:00:00Z",
        resolvedAt: "2026-01-02T00:00:00Z",
      },
    ];
    expect(rankInboxItems(items).map((item) => item.id)).toEqual(["b", "a"]);
  });
});
