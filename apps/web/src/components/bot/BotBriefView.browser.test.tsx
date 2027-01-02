// oxlint-disable t3code/no-mock-soup-in-tests -- renders BotBriefView against mocked multi-environment state and fixed UTC minute clock.
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ThreadId,
  type BotRouterInboxItem,
  type BotRouterOverviewSnapshot,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";
import type { AllEnvironmentsBotData } from "./useAllEnvironmentsBotData";

const ENV_FRESH = EnvironmentId.make("env:fresh");
const ENV_STALE = EnvironmentId.make("env:stale");
const BOT_FRESH = ThreadId.make("bot:fresh");
const BOT_STALE = ThreadId.make("bot:stale");

const state = vi.hoisted(() => ({
  nowMinute: "2026-08-20T12:00",
  botData: null as AllEnvironmentsBotData | null,
  receiptsByKey: {} as Record<string, unknown>,
  onOpenReview: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("../../hooks/useNowMinute", () => ({
  useNowMinute: () => state.nowMinute,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => state.navigate,
}));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => new Map()) as never,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShells: (() => []) as never,
  useProjects: (() => []) as never,
  useDelegatedUnderParent: (() => new Set<string>()) as never,
}));
vi.mock("./useAllEnvironmentsBotData", () => ({
  useAllEnvironmentsBotData: () => state.botData,
}));
vi.mock("./useMultiEnvBotInboxActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useMultiEnvBotInboxActions")>()),
  useMultiEnvBotInboxActions: () => ({
    busyByKey: new Set<string>(),
    pausingKey: null,
    busyGroupKeys: new Set<string>(),
    clearingAllUpdates: false,
    receiptsByKey: state.receiptsByKey,
    settledReceipts: [],
    actionGuardActive: false,
    guardOnItemSwitch: () => {},
    permissionsFor: () => ({
      canAct: true,
      canDismiss: true,
      canMutateWorkItem: true,
      canRefreshDelivery: true,
      canConfirmIssueCreate: true,
      canCreateMcm: true,
      canActOnTriage: true,
      canRespondToRuntimeRequest: true,
      canManageSupervision: true,
    }),
    approve: vi.fn(),
    decline: vi.fn(),
    answerUserInput: vi.fn(),
    performWatchdogAction: vi.fn(),
    muteThread: vi.fn(),
    pauseSupervision: vi.fn(),
    dismiss: vi.fn(),
    dismissGroup: vi.fn(),
    dismissAllUpdates: vi.fn(),
    confirmScope: vi.fn(),
    refreshDeliveryStatus: vi.fn(),
    confirmCreate: vi.fn(),
    createMcm: vi.fn(),
    skipRelease: vi.fn(),
    runTriageAction: vi.fn(),
    viewRequirement: vi.fn(),
    openThread: vi.fn(),
    primaryActionFor: () => null,
  }),
}));

import { BotBriefView } from "./BotBriefView";

function makeTarget(
  environmentId: EnvironmentId,
  label: string,
  botThreadId: ThreadId,
  overview: BotRouterOverviewSnapshot,
) {
  return {
    environmentId,
    label,
    machineKind: "desktop" as const,
    botName: "Bot",
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botThreadId },
    overview,
    loading: false,
    error: null,
    effectivePetStyle: "default" as const,
  };
}

function makeApproval(id: string, title: string): BotRouterInboxItem {
  return {
    id,
    kind: "approval",
    targetThreadId: ThreadId.make(`thread:${id}`),
    requestThreadId: ThreadId.make(`thread:${id}`),
    targetTitle: title,
    laneThreadId: null,
    summary: `Approve ${title}`,
    detail: null,
    requestId: null,
    createdAt: "2026-08-20T11:50:00.000Z" as never,
    resolvedAt: null,
    approval: {
      requestId: `req-${id}` as never,
      requestKind: "command",
      prompt: "echo ok",
      responseCapability: "live",
    },
  };
}

function makeBotData(
  targets: ReturnType<typeof makeTarget>[],
  needsYou: ReadonlyArray<{
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly item: BotRouterInboxItem;
  }> = [],
): AllEnvironmentsBotData {
  const byEnvironment = new Map(
    targets.map((target) => [
      target.environmentId,
      {
        environmentId: target.environmentId,
        environmentLabel: target.label,
        pendingCount: needsYou.filter((entry) => entry.environmentId === target.environmentId)
          .length,
        updateCount: 0,
        hasDanger: false,
        runningLaneCount: 0,
      },
    ]),
  );
  return {
    targets: targets as never,
    activeTarget: targets[0] as never,
    placement: "rail" as never,
    effectivePetStyle: "default" as never,
    visualState: needsYou.length > 0 ? "attention" : "idle",
    aggregated: {
      needsYou,
      updates: [],
      totalPendingCount: needsYou.length,
      totalUpdateCount: 0,
      hasDanger: false,
      totalRunningLaneCount: 0,
      byEnvironment,
    },
    totalWorkingCount: 0,
    hiddenByEnvironmentFilter: false,
    clearEnvironmentFilter: vi.fn(),
    refreshAll: vi.fn(),
    refreshEnvironment: vi.fn(),
  };
}

it("parses useNowMinute as UTC (:00Z) when folding quiet machines at the 24h boundary", async () => {
  state.nowMinute = "2026-08-20T12:00";
  state.receiptsByKey = {};
  state.onOpenReview.mockClear();
  const freshTarget = makeTarget(ENV_FRESH, "Fresh Mac", BOT_FRESH, {
    enabled: true,
    botThreadId: BOT_FRESH,
    routerContextTokens: null,
    routerContextWindowTokens: null,
    totalBypassedEventCount: 0 as never,
    totalEscalatedEventCount: 0 as never,
    inboxItems: [],
    lanes: [],
    latestRouterMessage: {
      role: "assistant",
      text: "Just inside 24h UTC window",
      createdAt: "2026-08-19T12:01:00.000Z" as never,
    },
    updatedAt: "2026-08-20T12:00:00.000Z" as never,
  });
  const staleTarget = makeTarget(ENV_STALE, "Stale Box", BOT_STALE, {
    enabled: true,
    botThreadId: BOT_STALE,
    routerContextTokens: null,
    routerContextWindowTokens: null,
    totalBypassedEventCount: 0 as never,
    totalEscalatedEventCount: 0 as never,
    inboxItems: [],
    lanes: [],
    latestRouterMessage: {
      role: "assistant",
      text: "Just outside 24h UTC window",
      createdAt: "2026-08-19T11:59:00.000Z" as never,
    },
    updatedAt: "2026-08-20T12:00:00.000Z" as never,
  });
  state.botData = makeBotData([freshTarget, staleTarget]);

  await using screen = await render(
    <BotBriefView
      preferredEnvironmentId={ENV_FRESH}
      onOpenRouter={vi.fn()}
      onOpenReview={state.onOpenReview}
      onOpenWatchdog={vi.fn()}
      onOpenLedger={vi.fn()}
      onOpenLane={vi.fn()}
    />,
  );

  const freshSection = screen.container.querySelector(
    `[data-bot-brief-machine-section="${ENV_FRESH}"]`,
  );
  const staleSection = screen.container.querySelector(
    `[data-bot-brief-machine-section="${ENV_STALE}"]`,
  );
  expect(freshSection?.textContent).toContain("Just inside 24h UTC window");
  expect(staleSection?.textContent).toContain("Nothing waiting");
});

it("skips optimistically settled items when opening Focus review in multi-machine view", async () => {
  state.nowMinute = "2026-08-20T12:00";
  state.onOpenReview.mockClear();
  const settledItem = makeApproval("settled-1", "Already approved");
  const pendingItem = makeApproval("pending-2", "Still waiting");
  state.receiptsByKey = {
    [`${ENV_FRESH}:settled-1`]: {
      id: "rcpt-1",
      key: `${ENV_FRESH}:settled-1`,
      environmentId: ENV_FRESH,
      environmentLabel: "Fresh Mac",
      itemId: "settled-1",
      kind: "approval",
      action: "approve",
      title: "Already approved",
      targetThreadId: settledItem.targetThreadId,
      itemCreatedAt: settledItem.createdAt,
      settledAt: Date.parse("2026-08-20T11:59:00.000Z"),
      suppressPending: true,
    },
  };
  const freshTarget = makeTarget(ENV_FRESH, "Fresh Mac", BOT_FRESH, {
    enabled: true,
    botThreadId: BOT_FRESH,
    routerContextTokens: null,
    routerContextWindowTokens: null,
    totalBypassedEventCount: 0 as never,
    totalEscalatedEventCount: 0 as never,
    inboxItems: [settledItem],
    lanes: [],
    updatedAt: "2026-08-20T12:00:00.000Z" as never,
  });
  const staleTarget = makeTarget(ENV_STALE, "Stale Box", BOT_STALE, {
    enabled: true,
    botThreadId: BOT_STALE,
    routerContextTokens: null,
    routerContextWindowTokens: null,
    totalBypassedEventCount: 0 as never,
    totalEscalatedEventCount: 0 as never,
    inboxItems: [pendingItem],
    lanes: [],
    updatedAt: "2026-08-20T12:00:00.000Z" as never,
  });
  const pendingThree = makeApproval("pending-3", "Third waiting");
  state.botData = makeBotData(
    [freshTarget, staleTarget],
    [
      {
        key: `${ENV_FRESH}:settled-1`,
        environmentId: ENV_FRESH,
        environmentLabel: "Fresh Mac",
        item: settledItem,
      },
      {
        key: `${ENV_STALE}:pending-2`,
        environmentId: ENV_STALE,
        environmentLabel: "Stale Box",
        item: pendingItem,
      },
      {
        key: `${ENV_STALE}:pending-3`,
        environmentId: ENV_STALE,
        environmentLabel: "Stale Box",
        item: pendingThree,
      },
    ],
  );

  await using _screen = await render(
    <BotBriefView
      preferredEnvironmentId={ENV_FRESH}
      onOpenRouter={vi.fn()}
      onOpenReview={state.onOpenReview}
      onOpenWatchdog={vi.fn()}
      onOpenLedger={vi.fn()}
      onOpenLane={vi.fn()}
    />,
  );

  await userEvent.click(page.getByRole("button", { name: "Focus review" }));
  expect(state.onOpenReview).toHaveBeenCalledWith(ENV_STALE, "pending-2");
});
