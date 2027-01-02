import {
  BOT_PET_PACK_STATES,
  CustomBotPetId,
  DEFAULT_SERVER_SETTINGS,
  type BotIconId,
  type BotPetDigest,
  type BotPetPackManifest,
  type EnvironmentId,
  type IsoDateTime,
  type ProjectId,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import { deriveMergedBotPetCatalog } from "@t3tools/client-runtime/state/botPets";
import { describe, expect, it } from "vite-plus/test";
import { deriveCustomBotPetSyncCounts, slugifyMobileBotPetId } from "../../state/botPets.logic";
import {
  BOT_SYMBOL_BY_ICON,
  botNativeIosSfSymbol,
  botSymbolName,
  formatBotTabBadgeCount,
  buildMobileBotSupervisionPatch,
  buildMobileBriefActiveThreads,
  buildMobileCrossMachinePendingSummary,
  buildMobileMultiEnvMissionFleet,
  deriveMobileMultiEnvInbox,
  filterMobileNonBotProjects,
  formatMobileCompactAge,
  isMobileBotSupervisionEligible,
  isMobileBotThread,
  isMobileThreadSupervisedByBot,
  rankMobileInboxItems,
  resolveEffectiveBotPetStyle,
} from "./bot.logic";
import {
  resolveAndroidMachineStripScrollX,
  summarizeOtherBotEnvironments,
} from "./botEnvironmentHeader.types";

const ENVIRONMENT_ID = "env-1" as EnvironmentId;

function serverConfigs(settings: {
  readonly botEnabled: boolean;
  readonly botThreadId: string | null;
}) {
  return new Map([[ENVIRONMENT_ID, { settings: settings as unknown as ServerSettings }]]);
}

function thread(id: string, projectId: string, archivedAt: string | null = null) {
  return {
    environmentId: ENVIRONMENT_ID,
    id: id as ThreadId,
    projectId: projectId as ProjectId,
    archivedAt,
  };
}

function project(id: string, workspaceRoot: string) {
  return {
    environmentId: ENVIRONMENT_ID,
    id: id as ProjectId,
    title: id,
    workspaceRoot,
  };
}

describe("isMobileBotThread", () => {
  it("hides the configured bot thread even when the bot switch is off", () => {
    expect(
      isMobileBotThread(
        thread("thread-1", "project-1"),
        serverConfigs({
          botEnabled: false,
          botThreadId: "thread-1" as ThreadId,
        }),
      ),
    ).toBe(true);
  });

  it("hides internal bot: threads without any server config", () => {
    expect(isMobileBotThread(thread("bot:123", "project-1"), new Map())).toBe(true);
  });

  it("keeps ordinary threads and archived bot threads visible", () => {
    expect(
      isMobileBotThread(
        thread("thread-2", "project-1"),
        serverConfigs({
          botEnabled: true,
          botThreadId: "thread-1" as ThreadId,
        }),
      ),
    ).toBe(false);
    expect(isMobileBotThread(thread("bot:123", "project-1", "2026-01-01"), new Map())).toBe(false);
  });
});

describe("filterMobileNonBotProjects", () => {
  const projects = [
    project("normal", "/work/normal"),
    project("bot-project", "/work/bot-project"),
    project("orphan-bot-project", "/work/bot"),
  ];
  const threads = [thread("thread-1", "normal"), thread("bot:123", "bot-project")];

  it("drops the bot project and its orphaned bot workspace while the bot is enabled", () => {
    expect(
      filterMobileNonBotProjects(
        projects,
        threads,
        serverConfigs({ botEnabled: true, botThreadId: "bot:123" as ThreadId }),
      ).map((entry) => entry.id),
    ).toEqual(["normal"]);
  });

  it("still drops them after the bot switch is turned off", () => {
    expect(
      filterMobileNonBotProjects(
        projects,
        threads,
        serverConfigs({ botEnabled: false, botThreadId: null }),
      ).map((entry) => entry.id),
    ).toEqual(["normal"]);
  });

  it("keeps a bot-named workspace that has an ordinary active thread", () => {
    expect(
      filterMobileNonBotProjects(
        [project("real-bot", "/work/bot")],
        [thread("thread-1", "real-bot")],
        serverConfigs({ botEnabled: false, botThreadId: null }),
      ).map((entry) => entry.id),
    ).toEqual(["real-bot"]);
  });
});

const BASE_THREAD_ID = "thread-1" as ThreadId;
const BASE_LINEAGE = {
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: BASE_THREAD_ID,
} as const;

function supervisionThread(overrides: Record<string, unknown> = {}) {
  return {
    id: BASE_THREAD_ID,
    archivedAt: null,
    lineage: BASE_LINEAGE,
    handoff: null,
    settledOverride: null,
    settledAt: null,
    ...overrides,
  } as unknown as Parameters<typeof isMobileBotSupervisionEligible>[0];
}

function botSettings(
  overrides: Partial<{
    botEnabled: boolean;
    botThreadId: ThreadId | null;
    botGlobalSupervision: boolean;
    botExcludedThreadIds: ThreadId[];
    botWatchedThreadIds: ThreadId[];
  }> = {},
): Parameters<typeof isMobileBotSupervisionEligible>[1] &
  Parameters<typeof isMobileThreadSupervisedByBot>[1] {
  return {
    botEnabled: true,
    botThreadId: null,
    botGlobalSupervision: false,
    botExcludedThreadIds: [],
    botWatchedThreadIds: [],
    ...overrides,
  } as unknown as Parameters<typeof isMobileBotSupervisionEligible>[1] &
    Parameters<typeof isMobileThreadSupervisedByBot>[1];
}

const OTHER_THREAD_ID = "thread-2" as ThreadId;

describe("isMobileBotSupervisionEligible", () => {
  it("requires the Bot switch and excludes its own thread", () => {
    expect(isMobileBotSupervisionEligible(supervisionThread(), botSettings())).toBe(true);
    expect(
      isMobileBotSupervisionEligible(supervisionThread(), botSettings({ botEnabled: false })),
    ).toBe(false);
    expect(
      isMobileBotSupervisionEligible(
        supervisionThread(),
        botSettings({ botThreadId: BASE_THREAD_ID }),
      ),
    ).toBe(false);
    expect(isMobileBotSupervisionEligible(supervisionThread(), botSettings())).toBe(true);
  });
});

describe("isMobileThreadSupervisedByBot", () => {
  it("covers global, manual and excluded modes", () => {
    expect(
      isMobileThreadSupervisedByBot(BASE_THREAD_ID, botSettings({ botGlobalSupervision: true })),
    ).toBe(true);
    expect(
      isMobileThreadSupervisedByBot(
        BASE_THREAD_ID,
        botSettings({ botWatchedThreadIds: [BASE_THREAD_ID] }),
      ),
    ).toBe(true);
    expect(isMobileThreadSupervisedByBot(BASE_THREAD_ID, botSettings())).toBe(false);
    expect(
      isMobileThreadSupervisedByBot(
        BASE_THREAD_ID,
        botSettings({
          botGlobalSupervision: true,
          botExcludedThreadIds: [BASE_THREAD_ID],
        }),
      ),
    ).toBe(false);
  });
});

describe("buildMobileBotSupervisionPatch", () => {
  it("pauses under global supervision by excluding the thread without touching the watch list", () => {
    expect(
      buildMobileBotSupervisionPatch(
        botSettings({
          botGlobalSupervision: true,
          botWatchedThreadIds: [BASE_THREAD_ID],
        }),
        BASE_THREAD_ID,
        "pause",
      ),
    ).toEqual({
      botExcludedThreadIds: [BASE_THREAD_ID],
      botWatchedThreadIds: [],
    });
  });

  it("pauses under manual supervision by excluding the thread and dropping the watch entry", () => {
    expect(
      buildMobileBotSupervisionPatch(
        botSettings({ botWatchedThreadIds: [BASE_THREAD_ID, OTHER_THREAD_ID] }),
        BASE_THREAD_ID,
        "pause",
      ),
    ).toEqual({
      botExcludedThreadIds: [BASE_THREAD_ID],
      botWatchedThreadIds: [OTHER_THREAD_ID],
    });
  });

  it("resumes by clearing the exclusion and watching the thread once", () => {
    expect(
      buildMobileBotSupervisionPatch(
        botSettings({
          botExcludedThreadIds: [BASE_THREAD_ID],
          botWatchedThreadIds: [BASE_THREAD_ID],
        }),
        BASE_THREAD_ID,
        "resume",
      ),
    ).toEqual({
      botExcludedThreadIds: [],
      botWatchedThreadIds: [BASE_THREAD_ID],
    });
    expect(buildMobileBotSupervisionPatch(botSettings(), BASE_THREAD_ID, "resume")).toEqual({
      botExcludedThreadIds: [],
      botWatchedThreadIds: [BASE_THREAD_ID],
    });
  });
});

describe("Bot icon mapping", () => {
  it("maps every BotIconId on Android and falls back to cpu on iOS", () => {
    const icons = Object.keys(BOT_SYMBOL_BY_ICON) as BotIconId[];
    expect(icons).toHaveLength(9);
    for (const icon of icons) {
      expect(botSymbolName(icon)).toBe(BOT_SYMBOL_BY_ICON[icon]);
    }
    expect(BOT_SYMBOL_BY_ICON.bot).toBe("robot");
    expect(botSymbolName("bot")).toBe("robot");
    expect(botSymbolName(undefined)).toBe(BOT_SYMBOL_BY_ICON.paw);
    // The custom "robot" glyph has no SF Symbol, so iOS uses the system cpu icon.
    expect(botNativeIosSfSymbol("bot")).toBe("cpu");
    expect(botNativeIosSfSymbol("cat")).toBe("cat");
  });

  it("resolves effective pet style with per-env > local device > env default precedence", () => {
    const envA = "env-a" as EnvironmentId;
    const envB = "env-b" as EnvironmentId;
    expect(resolveEffectiveBotPetStyle(null, undefined)).toBe("hakimi");
    expect(resolveEffectiveBotPetStyle(null, "pixel_cat")).toBe("pixel_cat");
    expect(resolveEffectiveBotPetStyle("dewey", "pixel_cat")).toBe("dewey");
    expect(resolveEffectiveBotPetStyle("pixel_cat", "dewey")).toBe("pixel_cat");
    expect(
      resolveEffectiveBotPetStyle("dewey", "pixel_cat", { [envA]: "custom:mochi" }, envA),
    ).toBe("custom:mochi");
    expect(
      resolveEffectiveBotPetStyle("dewey", "pixel_cat", { [envA]: "custom:mochi" }, envB),
    ).toBe("dewey");
  });

  it("formats WeChat-style Bot tab badge counts capped at 99+", () => {
    expect(formatBotTabBadgeCount(0)).toBeNull();
    expect(formatBotTabBadgeCount(-3)).toBeNull();
    expect(formatBotTabBadgeCount(Number.NaN)).toBeNull();
    expect(formatBotTabBadgeCount(1)).toBe("1");
    expect(formatBotTabBadgeCount(42)).toBe("42");
    expect(formatBotTabBadgeCount(99)).toBe("99");
    expect(formatBotTabBadgeCount(100)).toBe("99+");
    expect(formatBotTabBadgeCount(250)).toBe("99+");
  });
});

describe("buildMobileCrossMachinePendingSummary", () => {
  const envA = "env-a" as EnvironmentId;
  const envB = "env-b" as EnvironmentId;
  const envC = "env-c" as EnvironmentId;

  const makeOverview = (items: ReadonlyArray<Record<string, unknown>>) =>
    ({
      botThreadId: null,
      inboxItems: items,
      lanes: [],
      routerContextTokens: null,
      routerContextWindowTokens: null,
      totalBypassedEventCount: 0,
      totalEscalatedEventCount: 0,
      updatedAt: "2026-01-01T00:00:00Z",
    }) as never;

  it("aggregates pending decisions across sibling machines and picks the highest-priority switch target", () => {
    const summary = buildMobileCrossMachinePendingSummary({
      targets: [
        { environmentId: envA, label: "Machine A" },
        { environmentId: envB, label: "Machine B" },
        { environmentId: envC, label: "Machine C" },
      ],
      activeEnvironmentId: envA,
      overviewsByEnv: new Map([
        [envA, makeOverview([])],
        [
          envB,
          makeOverview([
            {
              id: "triage:b1",
              kind: "triage_proposal",
              targetThreadId: null,
              targetTitle: "Triage ticket on B",
              laneThreadId: null,
              summary: "",
              detail: null,
              requestId: null,
              createdAt: "2026-01-01T00:00:05Z",
              resolvedAt: null,
            },
          ]),
        ],
        [
          envC,
          makeOverview([
            {
              id: "watchdog:c1",
              kind: "watchdog_circuit_open",
              targetThreadId: null,
              targetTitle: "Circuit open on C",
              laneThreadId: null,
              summary: "",
              detail: null,
              requestId: null,
              createdAt: "2026-01-01T00:00:01Z",
              resolvedAt: null,
            },
          ]),
        ],
      ]),
      threadShells: [],
    });

    expect(summary.totalPendingCount).toBe(2);
    expect(summary.localPendingCount).toBe(0);
    expect(summary.otherPendingCount).toBe(2);
    expect(summary.otherMachineCount).toBe(2);
    expect(summary.otherHasDanger).toBe(true);
    expect(summary.primaryOtherTarget).toEqual({
      environmentId: envC,
      environmentLabel: "Machine C",
      pendingCount: 1,
      firstTitle: "Circuit open on C",
      hasDanger: true,
    });
  });

  it("splits local and remote pending items when both active and sibling machines need decisions", () => {
    const summary = buildMobileCrossMachinePendingSummary({
      targets: [
        { environmentId: envA, label: "Machine A" },
        { environmentId: envB, label: "Machine B" },
      ],
      activeEnvironmentId: envA,
      overviewsByEnv: new Map([
        [
          envB,
          makeOverview([
            {
              id: "approval:b1",
              kind: "approval",
              targetThreadId: null,
              targetTitle: "Approve deploy on B",
              laneThreadId: null,
              summary: "",
              detail: null,
              requestId: null,
              createdAt: "2026-01-01T00:00:02Z",
              resolvedAt: null,
            },
          ]),
        ],
      ]),
      activeOverviewOverride: makeOverview([
        {
          id: "approval:a1",
          kind: "approval",
          targetThreadId: null,
          targetTitle: "Approve local command",
          laneThreadId: null,
          summary: "",
          detail: null,
          requestId: null,
          createdAt: "2026-01-01T00:00:03Z",
          resolvedAt: null,
        },
      ]),
      threadShells: [],
    });

    expect(summary.totalPendingCount).toBe(2);
    expect(summary.localPendingCount).toBe(1);
    expect(summary.localFirstTitle).toBe("Approve local command");
    expect(summary.otherPendingCount).toBe(1);
    expect(summary.otherMachineCount).toBe(1);
    expect(summary.primaryOtherTarget).toEqual({
      environmentId: envB,
      environmentLabel: "Machine B",
      pendingCount: 1,
      firstTitle: "Approve deploy on B",
      hasDanger: false,
    });
  });
});

describe("Supervision summary helpers", () => {
  it("formats compact relative ages for cards and health checks", () => {
    const now = Date.parse("2026-01-01T12:00:00.000Z");
    expect(formatMobileCompactAge("2026-01-01T11:59:15.000Z", now)).toBe("45s");
    expect(formatMobileCompactAge("2026-01-01T11:49:00.000Z", now)).toBe("11m");
    expect(formatMobileCompactAge("2026-01-01T09:00:00.000Z", now)).toBe("3h");
    expect(formatMobileCompactAge("2025-12-29T12:00:00.000Z", now)).toBe("3d");
    expect(formatMobileCompactAge(null, now)).toBe("");
  });

  it("ranks inbox items and drops resolved ones", () => {
    const items = [
      { id: "m", kind: "mention", resolvedAt: null, createdAt: "2026-01-01T00:00:00Z" },
      {
        id: "c",
        kind: "watchdog_circuit_open",
        resolvedAt: null,
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "r",
        kind: "approval",
        resolvedAt: "2026-01-02T00:00:00Z",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ] as never;
    expect(rankMobileInboxItems(items).map((item) => item.id)).toEqual(["c", "m"]);
  });
});

describe("summarizeOtherBotEnvironments", () => {
  it("aggregates pending counts and danger across sibling hosts excluding the active host", () => {
    const envA = "env-a" as EnvironmentId;
    const envB = "env-b" as EnvironmentId;
    const envC = "env-c" as EnvironmentId;
    const items = [
      {
        environmentId: envA,
        label: "GM5pro",
        botName: "Bot",
        status: { tone: "danger" as const, pendingCount: 5 },
      },
      {
        environmentId: envB,
        label: "MacMini",
        botName: "Bot",
        status: { tone: "attention" as const, pendingCount: 2 },
      },
      {
        environmentId: envC,
        label: "Cloud-VPS",
        botName: "Bot",
        status: { tone: "danger" as const, pendingCount: 0 },
      },
    ];
    expect(summarizeOtherBotEnvironments(items, envA)).toEqual({
      activeItem: items[0],
      otherPendingCount: 2,
      otherHasDanger: true,
    });
    expect(summarizeOtherBotEnvironments(items, envC)).toEqual({
      activeItem: items[2],
      otherPendingCount: 7,
      otherHasDanger: true,
    });
    expect(summarizeOtherBotEnvironments(items, null)).toEqual({
      activeItem: null,
      otherPendingCount: 7,
      otherHasDanger: true,
    });
  });

  it("centers and clamps Android horizontal strip scroll offsets in physical coordinates for LTR and RTL", () => {
    expect(
      resolveAndroidMachineStripScrollX({
        chipX: 120,
        chipWidth: 80,
        viewportWidth: 0,
        contentWidth: 500,
      }),
    ).toBeNull();
    // Left-edge chip clamps to 0.
    expect(
      resolveAndroidMachineStripScrollX({
        chipX: 0,
        chipWidth: 90,
        viewportWidth: 260,
        contentWidth: 560,
      }),
    ).toBe(0);
    // Middle chip centers cleanly.
    expect(
      resolveAndroidMachineStripScrollX({
        chipX: 200,
        chipWidth: 100,
        viewportWidth: 260,
        contentWidth: 560,
      }),
    ).toBe(120);
    // Rightmost chip (including RTL's first chip at x ≈ contentWidth - width) clamps to maxOffset.
    expect(
      resolveAndroidMachineStripScrollX({
        chipX: 470,
        chipWidth: 90,
        viewportWidth: 260,
        contentWidth: 560,
      }),
    ).toBe(300);
  });
});

describe("multi-machine inbox, fleet, and brief aggregation", () => {
  const envA = "env-a" as EnvironmentId;
  const envB = "env-b" as EnvironmentId;
  const projA = "proj-a" as ProjectId;
  const projB = "proj-b" as ProjectId;
  const threadA = "thread-a" as ThreadId;
  const threadB = "thread-b" as ThreadId;

  const makeShell = (
    envId: EnvironmentId,
    id: ThreadId,
    projectId: ProjectId,
    title: string,
    overrides: Record<string, unknown> = {},
  ) =>
    ({
      environmentId: envId,
      id,
      projectId,
      title,
      branch: null,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      handoff: null,
      pullRequests: [],
      updatedAt: "2026-04-01T00:00:00Z",
      source: { status: "running", pendingBackgroundTasks: [] },
      runtime: {
        status: "running",
        activeRunId: "run:1",
        providerInstanceId: "provider:1",
        providerName: null,
        lastError: null,
        updatedAt: "2026-04-01T00:00:00Z",
      },
      latestRun: null,
      ...overrides,
    }) as never;

  it("derives unified multi-env inbox items, filters per machine, and reconciles settled shells", () => {
    const overviewA = {
      botThreadId: "bot-a" as ThreadId,
      inboxItems: [
        {
          id: "app:a1",
          kind: "approval",
          targetThreadId: threadA,
          targetTitle: "Stale title A",
          laneThreadId: null,
          summary: "",
          detail: null,
          requestId: null,
          createdAt: "2026-04-01T00:00:01Z",
          resolvedAt: null,
        },
      ],
      lanes: [],
      routerContextTokens: null,
      routerContextWindowTokens: null,
      totalBypassedEventCount: 0,
      totalEscalatedEventCount: 0,
      updatedAt: "2026-04-01T00:00:01Z",
    } as never;
    const overviewB = {
      botThreadId: "bot-b" as ThreadId,
      inboxItems: [
        {
          id: "wd:b1",
          kind: "watchdog_circuit_open",
          targetThreadId: threadB,
          targetTitle: "Stalled job B",
          laneThreadId: null,
          summary: "",
          detail: null,
          requestId: null,
          createdAt: "2026-04-01T00:00:02Z",
          resolvedAt: null,
        },
      ],
      lanes: [],
      routerContextTokens: null,
      routerContextWindowTokens: null,
      totalBypassedEventCount: 2,
      totalEscalatedEventCount: 0,
      updatedAt: "2026-04-01T00:00:02Z",
    } as never;

    const all = deriveMobileMultiEnvInbox({
      targets: [
        { environmentId: envA, label: "Mac Studio" },
        { environmentId: envB, label: "Linux Box" },
      ],
      overviewsByEnv: new Map([
        [envA, overviewA],
        [envB, overviewB],
      ]),
      threadShells: [makeShell(envA, threadA, projA, "Renamed Thread A")],
      filterEnvironmentId: null,
    });
    expect(all.needsYou.map((entry) => [entry.environmentId, entry.item.targetTitle])).toEqual([
      [envB, "Stalled job B"],
      [envA, "Renamed Thread A"],
    ]);

    const onlyA = deriveMobileMultiEnvInbox({
      targets: [
        { environmentId: envA, label: "Mac Studio" },
        { environmentId: envB, label: "Linux Box" },
      ],
      overviewsByEnv: new Map([
        [envA, overviewA],
        [envB, overviewB],
      ]),
      threadShells: [makeShell(envA, threadA, projA, "Renamed Thread A")],
      filterEnvironmentId: envA,
    });
    expect(onlyA.needsYou.map((entry) => entry.environmentId)).toEqual([envA]);
    expect(onlyA.aggregation.totalPendingCount).toBe(2);
  });

  it("aggregates supervised threads across machines for Mission Fleet and Daily Brief", () => {
    const settingsA = {
      ...DEFAULT_SERVER_SETTINGS,
      botEnabled: true,
      botGlobalSupervision: true,
    };
    const settingsB = {
      ...DEFAULT_SERVER_SETTINGS,
      botEnabled: true,
      botGlobalSupervision: true,
    };
    const threads = [
      makeShell(envA, threadA, projA, "Build API", {
        source: { status: "running", pendingBackgroundTasks: [] },
        updatedAt: "2026-04-01T01:00:00Z",
      }),
      makeShell(envB, threadB, projB, "Deploy worker", {
        hasPendingApprovals: true,
        source: { status: "waiting", pendingBackgroundTasks: [] },
        updatedAt: "2026-04-01T02:00:00Z",
      }),
    ];
    const projects = [
      { environmentId: envA, id: projA, title: "Backend" },
      { environmentId: envB, id: projB, title: "Worker" },
    ];

    const fleet = buildMobileMultiEnvMissionFleet({
      sources: [
        {
          environmentId: envA,
          environmentLabel: "Mac Studio",
          settings: settingsA,
          lanes: [],
          watchdogTargets: [],
          workItems: [],
        },
        {
          environmentId: envB,
          environmentLabel: "Linux Box",
          settings: settingsB,
          lanes: [],
          watchdogTargets: [],
          workItems: [],
        },
      ],
      threads,
      projects,
      nowMs: Date.parse("2026-04-01T03:00:00Z"),
    });
    expect(fleet.summary).toMatchObject({ total: 2, running: 1, attention: 1, danger: 0 });
    expect(fleet.activeRows.map((entry) => [entry.environmentLabel, entry.row.title])).toEqual([
      ["Linux Box", "Deploy worker"],
      ["Mac Studio", "Build API"],
    ]);

    const briefRows = buildMobileBriefActiveThreads({
      targets: [
        { environmentId: envA, label: "Mac Studio", settings: settingsA },
        { environmentId: envB, label: "Linux Box", settings: settingsB },
      ],
      overviewsByEnv: new Map(),
      threads,
      projects,
    });
    expect(briefRows.map((row) => [row.environmentId, row.status, row.title])).toEqual([
      [envB, "attention", "Deploy worker"],
      [envA, "running", "Build API"],
    ]);
  });
});

describe("custom Bot pet sync counts and ID slugification", () => {
  const envA = "env-a" as EnvironmentId;
  const envB = "env-b" as EnvironmentId;
  const mochiId = CustomBotPetId.make("mochi");
  const digest1 = "a".repeat(64) as BotPetDigest;
  const digest2 = "b".repeat(64) as BotPetDigest;

  const pack = (overrides: Partial<BotPetPackManifest> = {}): BotPetPackManifest => ({
    id: mochiId,
    name: "Mochi",
    format: "webp",
    digest: digest1,
    states: [...BOT_PET_PACK_STATES],
    sizeBytes: 2048,
    updatedAt: "2026-04-01T00:00:00.000Z" as IsoDateTime,
    deletedAt: null,
    ...overrides,
  });

  it("tracks synced N/M counts across capable environments without extra RPC calls", () => {
    const snapA = {
      packs: [
        pack({
          name: "Mochi V2",
          digest: digest2,
          updatedAt: "2026-04-02T00:00:00.000Z" as IsoDateTime,
        }),
      ],
    };
    const snapBStale = {
      packs: [
        pack({
          name: "Mochi",
          digest: digest1,
          updatedAt: "2026-04-01T00:00:00.000Z" as IsoDateTime,
        }),
      ],
    };
    const mergedPartial = deriveMergedBotPetCatalog([
      { environmentId: envA, snapshot: snapA },
      { environmentId: envB, snapshot: snapBStale },
    ]);
    const partialCounts = deriveCustomBotPetSyncCounts({
      mergedCatalog: mergedPartial,
      capableEnvironmentIds: [envA, envB],
      snapshotsByEnv: new Map([
        [envA, snapA],
        [envB, snapBStale],
      ]),
    });
    expect(partialCounts.get(mochiId)).toEqual({ syncedCount: 1, totalCapableCount: 2 });

    const snapBSynced = {
      packs: [
        pack({
          name: "Mochi V2",
          digest: digest2,
          updatedAt: "2026-04-02T00:00:00.000Z" as IsoDateTime,
        }),
      ],
    };
    const mergedFull = deriveMergedBotPetCatalog([
      { environmentId: envA, snapshot: snapA },
      { environmentId: envB, snapshot: snapBSynced },
    ]);
    const fullCounts = deriveCustomBotPetSyncCounts({
      mergedCatalog: mergedFull,
      capableEnvironmentIds: [envA, envB],
      snapshotsByEnv: new Map([
        [envA, snapA],
        [envB, snapBSynced],
      ]),
    });
    expect(fullCounts.get(mochiId)).toEqual({ syncedCount: 2, totalCapableCount: 2 });
  });

  it("slugifies ASCII, Unicode, and reserved names into valid CustomBotPetIds", () => {
    expect(slugifyMobileBotPetId("Mochi Cat!")).toBe("mochi-cat");
    expect(slugifyMobileBotPetId("dewey")).toBe("dewey-pet");
    expect(slugifyMobileBotPetId("七喜")).toMatch(/^pet-[a-z0-9]+$/);
  });
});
