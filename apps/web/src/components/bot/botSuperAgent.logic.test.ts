import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyAmbientSessionSelection,
  applyBotBriefHandoffSelection,
  buildAmbientBotRoutedPrompt,
  contractLinePreview,
  countOpenCircuits,
  countWatchdogAttention,
  formatBotBriefMastheadLead,
  formatRecoveryCount,
  groupAmbientTargetsByEnvironment,
  parseLaneContract,
  rankInboxItems,
  rankWatchdogTargets,
  resolveAmbientReplyRoute,
  watchdogHealthRank,
  watchdogTone,
  withBotTarget,
  type AmbientReplyTarget,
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

  it("syncs filtered machine when switching the Daily Brief handoff target and keeps unfiltered mode intact", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");

    // When filtered to Machine A, picking Machine B switches both filter & handoff target.
    expect(
      applyBotBriefHandoffSelection({
        activeFilterEnvId: envA,
        selectedHandoffEnvId: envB,
      }),
    ).toEqual({
      nextFilterEnvId: envB,
      nextHandoffEnvId: envB,
    });

    // When unfiltered ("All machines"), picking Machine B updates handoff without narrowing filter.
    expect(
      applyBotBriefHandoffSelection({
        activeFilterEnvId: null,
        selectedHandoffEnvId: envB,
      }),
    ).toEqual({
      nextFilterEnvId: null,
      nextHandoffEnvId: envB,
    });
  });

  it("formats brief summaries without placeholder conflicts when running and pending counts differ", () => {
    expect(
      formatBotBriefMastheadLead({
        runningCount: 2,
        pendingCount: 1,
        settledSessionCount: 0,
        botName: "Bot",
      }),
    ).toBe("Moving 2 threads forward, with 1 decision waiting for your sign-off.");
    expect(
      formatBotBriefMastheadLead({
        runningCount: 1,
        pendingCount: 3,
        settledSessionCount: 0,
        botName: "Bot",
      }),
    ).toBe("Moving 1 thread forward, with 3 decisions waiting for your sign-off.");
  });
});

describe("Bot ambient multi-select and @bot routing", () => {
  const envMac = EnvironmentId.make("env:mac");
  const envLinux = EnvironmentId.make("env:linux");
  const makeTarget = (
    env: EnvironmentId,
    label: string,
    botName: string,
    id: string,
    title: string,
  ): AmbientReplyTarget => ({
    key: `${env}:${id}`,
    environmentId: env,
    environmentLabel: label,
    machineKind: "server",
    botName,
    threadId: ThreadId.make(id),
    title,
    projectTitle: "t3code",
  });

  it("supports plain click, Shift range select, and Cmd/Ctrl toggle", () => {
    const ordered = ["k1", "k2", "k3", "k4"];
    const first = applyAmbientSessionSelection({
      orderedKeys: ordered,
      currentSelectedKeys: [],
      anchorKey: null,
      clickedKey: "k1",
      shiftKey: false,
      toggleKey: false,
    });
    expect(first).toEqual({ selectedKeys: ["k1"], anchorKey: "k1" });

    const range = applyAmbientSessionSelection({
      orderedKeys: ordered,
      currentSelectedKeys: first.selectedKeys,
      anchorKey: first.anchorKey,
      clickedKey: "k3",
      shiftKey: true,
      toggleKey: false,
    });
    expect(range).toEqual({ selectedKeys: ["k1", "k2", "k3"], anchorKey: "k1" });

    const toggled = applyAmbientSessionSelection({
      orderedKeys: ordered,
      currentSelectedKeys: range.selectedKeys,
      anchorKey: range.anchorKey,
      clickedKey: "k2",
      shiftKey: false,
      toggleKey: true,
    });
    expect(toggled).toEqual({ selectedKeys: ["k1", "k3"], anchorKey: "k2" });
  });

  it("routes directly to selected threads when no bot is mentioned, and groups by environment when @bot is mentioned", () => {
    const t1 = makeTarget(envMac, "GM5pro", "哈基米", "t1", "PR #1673");
    const t2 = makeTarget(envMac, "GM5pro", "哈基米", "t2", "Login fix");
    const t3 = makeTarget(envLinux, "Cloud IDE", "七喜", "t3", "Deploy worker");
    const fallback = {
      environmentId: envMac,
      environmentLabel: "GM5pro",
      machineKind: "server" as const,
      botName: "哈基米",
    };

    const direct = resolveAmbientReplyRoute({
      text: "先重新跑一下单测",
      selectedTargets: [t1, t3],
      knownBotNames: ["哈基米", "七喜"],
      fallbackBotTarget: fallback,
    });
    expect(direct.kind).toBe("threads");
    if (direct.kind === "threads") {
      expect(direct.targets.map((target) => target.key)).toEqual([t1.key, t3.key]);
      expect(
        groupAmbientTargetsByEnvironment(direct.targets).map((group) => [
          group.environmentLabel,
          group.targets.length,
        ]),
      ).toEqual([
        ["GM5pro", 1],
        ["Cloud IDE", 1],
      ]);
    }

    const botRouted = resolveAmbientReplyRoute({
      text: "请 @哈基米 统一帮我跟进这三个会话",
      selectedTargets: [t1, t3, t2],
      knownBotNames: ["哈基米", "七喜"],
      fallbackBotTarget: fallback,
    });
    expect(botRouted.kind).toBe("bot_by_environment");
    if (botRouted.kind === "bot_by_environment") {
      expect(botRouted.groups.map((group) => group.environmentId)).toEqual([envMac, envLinux]);
      expect(botRouted.groups[0]?.targets.map((target) => target.threadId)).toEqual([
        t1.threadId,
        t2.threadId,
      ]);
      expect(botRouted.groups[1]?.targets.map((target) => target.threadId)).toEqual([t3.threadId]);
    }

    const genericBotMention = resolveAmbientReplyRoute({
      text: "@bot 帮我看下",
      selectedTargets: [t3],
      knownBotNames: ["七喜"],
      fallbackBotTarget: fallback,
    });
    expect(genericBotMention.kind).toBe("bot_by_environment");

    const empty = resolveAmbientReplyRoute({
      text: "今天有什么待办",
      selectedTargets: [],
      knownBotNames: ["哈基米"],
      fallbackBotTarget: fallback,
    });
    expect(empty).toEqual({ kind: "default_bot", target: fallback });
  });

  it("formats single and multi-thread routed prompts with thread context", () => {
    const t1 = makeTarget(envMac, "GM5pro", "哈基米", "t1", "PR #1673");
    const t2 = makeTarget(envMac, "GM5pro", "哈基米", "t2", "Login fix");
    expect(buildAmbientBotRoutedPrompt({ targets: [t1], text: "@哈基米 盯着 CI" })).toBe(
      "[Context: Project: t3code · Thread: PR #1673 · Thread id: t1]\n@哈基米 盯着 CI",
    );
    expect(buildAmbientBotRoutedPrompt({ targets: [t1, t2], text: "@哈基米 一起检查" })).toBe(
      "[Context threads:\n- Project: t3code · Thread: PR #1673 · Thread id: t1\n- Project: t3code · Thread: Login fix · Thread id: t2]\n@哈基米 一起检查",
    );
  });
});
