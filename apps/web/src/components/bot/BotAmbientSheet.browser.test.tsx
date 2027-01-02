// oxlint-disable t3code/no-mock-soup-in-tests -- renders BotAmbientPanelContent against mocked multi-environment state, matching BotMissionPanel.browser.test.tsx.
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  PositiveInt,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  WorkItemId,
  type BotRouterInboxItem,
  type EnvironmentMachineKind,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { useUiStateStore } from "../../uiStateStore";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import type { ThreadRouteTarget } from "../../threadRoutes";
import { closeBotAmbientSheet, setBotAmbientTab, toggleBotAmbientSheet } from "./botAmbientStore";
import {
  BOT_QUICK_INVOKE_DRAFTS_STORAGE_KEY,
  resetBotQuickInvokeDraftStoreForTest,
} from "./botQuickInvokeDraftStore";
import type {
  AllEnvironmentsBotData,
  BotEnvironmentOverviewEntry,
} from "./useAllEnvironmentsBotData";

const ENV_GM5 = EnvironmentId.make("env:gm5");
const ENV_MBP = EnvironmentId.make("env:mbp");
const ENV_CLOUD = EnvironmentId.make("env:cloud");
const ENV_GPU = EnvironmentId.make("env:gpu");

const PROJ_APKSIM = ProjectId.make("proj:apksim");
const PROJ_BILLING = ProjectId.make("proj:billing");
const PROJ_T3CODE = ProjectId.make("proj:t3code");
const PROJ_MOBILE = ProjectId.make("proj:mobile");

const THREAD_1 = ThreadId.make("thread:1");
const THREAD_2 = ThreadId.make("thread:2");
const THREAD_3 = ThreadId.make("thread:3");
const THREAD_4 = ThreadId.make("thread:4");
const BOT_GM5 = ThreadId.make("bot:gm5");
const BOT_CLOUD = ThreadId.make("bot:cloud");
const BOT_MBP = ThreadId.make("bot:mbp");

const mockState = vi.hoisted(() => ({
  botData: null as AllEnvironmentsBotData | null,
  shownTarget: null as ThreadRouteTarget | null,
  environments: [] as Array<{ readonly environmentId: EnvironmentId; readonly label: string }>,
  connectedIds: [] as EnvironmentId[],
  machines: new Map<EnvironmentId, EnvironmentMachineKind>(),
  projects: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly title: string;
    readonly isScratch?: boolean;
  }>,
  serverConfigs: new Map<
    EnvironmentId,
    { readonly settings: typeof DEFAULT_SERVER_SETTINGS; readonly workItems: boolean }
  >(),
  workItemsByEnv: new Map<EnvironmentId, readonly WorkItemSummary[]>(),
  startTurnCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, unknown>;
  }>,
  mutateWorkItemCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, unknown>;
  }>,
  navigate: vi.fn(),
}));

vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => mockState.navigate,
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: ((atom: { readonly __kind?: string }) => {
    if (atom?.__kind === "workItemsByEnv") return mockState.workItemsByEnv;
    return new Map(
      mockState.environments.map((env) => [
        env.environmentId,
        {
          canAct: true,
          canDismiss: true,
          canMutateWorkItem: true,
          canRefreshDelivery: true,
          canCreateMcm: true,
          canSkipRelease: true,
          canConfirmIssueCreate: true,
          canActOnTriage: true,
          canRespondToRuntimeRequest: true,
          canManageSupervision: true,
          canOperate: true,
          canEnsureBot: true,
          canCreateTodo: true,
          canCompleteTodo: true,
        },
      ]),
    );
  }) as never,
}));

vi.mock(import("./useAllEnvironmentsBotData"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAllEnvironmentsBotData: () => mockState.botData!,
}));

vi.mock(import("./botBriefShared"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    workItemsByEnvironmentIdsAtom: (() => ({ __kind: "workItemsByEnv" })) as never,
  };
});

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironments: (() => ({
    isReady: true,
    environments: mockState.environments,
    presentationById: new Map(),
  })) as never,
  useEnvironmentIdentities: () => mockState.environments,
  useConnectedEnvironmentIds: () => mockState.connectedIds,
  usePrimaryEnvironmentId: () => ENV_GM5,
  useEnvironmentMachines: () => mockState.machines,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProjects: (() => mockState.projects) as never,
  useQuietThreadShell: () => null,
  useQuietThreadShells: (() => []) as never,
  useServerConfigs: (() => mockState.serverConfigs) as never,
  useDelegatedUnderParent: () => new Set<string>(),
}));

vi.mock(import("../../hooks/useShownThreadRouteTarget"), async (importOriginal) => ({
  ...(await importOriginal()),
  useShownThreadRouteTarget: () => ({ shownTarget: mockState.shownTarget, modalOpen: false }),
}));

vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async (call: {
      readonly environmentId: EnvironmentId;
      readonly input: Record<string, unknown>;
    }) => {
      mockState.startTurnCalls.push(call);
      return { _tag: "Success" as const, value: {} };
    }) as never,
}));

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() =>
    async (call: {
      readonly environmentId: EnvironmentId;
      readonly input: Record<string, unknown>;
    }) => {
      mockState.mutateWorkItemCalls.push(call);
      return { _tag: "Success" as const, value: {} };
    }) as never,
}));

import { BotAmbientPanelContent } from "./BotAmbientSheet";

function setupMultiEnvironmentFixture() {
  localStorage.removeItem("t3code:bot-ambient-view-mode:v1");
  localStorage.removeItem("t3code:bot-ambient-esc-dismissed:v1");
  localStorage.removeItem("t3code:bot-ambient-arrow-nav-used:v1");
  localStorage.removeItem(BOT_QUICK_INVOKE_DRAFTS_STORAGE_KEY);
  resetBotQuickInvokeDraftStoreForTest();
  mockState.shownTarget = null;
  useUiStateStore.setState({ sidebarExcludedEnvironmentIds: [] });
  setBotAmbientTab("decisions");
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

  mockState.startTurnCalls = [];
  mockState.mutateWorkItemCalls = [];
  mockState.navigate.mockReset();

  mockState.environments = [
    { environmentId: ENV_GM5, label: "GM5pro" },
    { environmentId: ENV_MBP, label: "MacBook Pro" },
    { environmentId: ENV_CLOUD, label: "Cloud IDE" },
    { environmentId: ENV_GPU, label: "GPU-02" },
  ];
  mockState.connectedIds = [ENV_GM5, ENV_MBP, ENV_CLOUD];
  mockState.machines = new Map<EnvironmentId, EnvironmentMachineKind>([
    [ENV_GM5, "mac-studio"],
    [ENV_MBP, "laptop"],
    [ENV_CLOUD, "cloud"],
    [ENV_GPU, "server"],
  ]);
  mockState.projects = [
    { environmentId: ENV_GM5, id: PROJ_APKSIM, title: "apksim" },
    { environmentId: ENV_GM5, id: PROJ_T3CODE, title: "t3code" },
    { environmentId: ENV_CLOUD, id: PROJ_BILLING, title: "billing-worker" },
    { environmentId: ENV_MBP, id: PROJ_MOBILE, title: "mobile-app" },
  ];

  const gm5Settings = {
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botName: "哈基米",
    botThreadId: BOT_GM5,
  };
  const cloudSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botName: "七喜",
    botThreadId: BOT_CLOUD,
  };
  const mbpSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botName: "哈基米",
    botThreadId: BOT_MBP,
  };

  mockState.serverConfigs = new Map([
    [ENV_GM5, { settings: gm5Settings, workItems: true }],
    [ENV_CLOUD, { settings: cloudSettings, workItems: true }],
    [ENV_MBP, { settings: mbpSettings, workItems: true }],
  ]);

  const nowIso = "2026-12-30T02:00:00.000Z";
  const olderIso = "2026-12-30T01:36:00.000Z";

  const item1: BotRouterInboxItem = {
    id: "item-gm5-1",
    kind: "lane_attention",
    targetThreadId: THREAD_1,
    targetTitle: "修复 apksim 边界单测并提交 PR",
    laneThreadId: null,
    summary: "CI checks failing",
    detail: null,
    requestId: null,
    createdAt: nowIso,
    resolvedAt: null,
    recentMessages: [
      {
        role: "user",
        text: TrimmedNonEmptyString.make("帮我修复 matrix_bounds_test 的边界用例并推送到当前 PR"),
      },
      {
        role: "assistant",
        text: TrimmedNonEmptyString.make(
          "已修复矩阵裁剪，但 CI 在 matrix_bounds_test.cpp:142 断言失败，需要确认空矩阵时应返回 0 还是抛错。",
        ),
      },
    ],
    laneAttention: {
      reason: "pr_blocker",
      prRef: TrimmedNonEmptyString.make("aglose/apksim#1673"),
      prUrl: TrimmedNonEmptyString.make("https://github.com/aglose/apksim/pull/1673"),
      prNumber: PositiveInt.make(1673),
      prFaults: ["failing"],
    },
  };

  const item2: BotRouterInboxItem = {
    id: "item-cloud-2",
    kind: "approval",
    targetThreadId: THREAD_2,
    requestThreadId: THREAD_2,
    targetTitle: "清理离线重试队列并补索引",
    laneThreadId: null,
    summary: "Waiting for approval",
    detail: null,
    requestId: RuntimeRequestId.make("req-2"),
    createdAt: nowIso,
    resolvedAt: null,
    recentMessages: [
      {
        role: "assistant",
        text: TrimmedNonEmptyString.make(
          "准备在 staging 库运行 migration 20261230_retry_idx.sql，预计耗时 3 秒，是否允许执行？",
        ),
      },
    ],
    approval: {
      requestId: RuntimeRequestId.make("req-2"),
      requestKind: "command",
      prompt: "psql $STAGING_DB -f migrations/20261230_retry_idx.sql",
      responseCapability: "live",
    },
  };

  const item3: BotRouterInboxItem = {
    id: "item-gm5-3",
    kind: "lane_attention",
    targetThreadId: THREAD_3,
    targetTitle: "优化暗色模式侧栏对比度",
    laneThreadId: null,
    summary: "Run failed",
    detail: null,
    requestId: null,
    createdAt: olderIso,
    resolvedAt: null,
    recentMessages: [
      {
        role: "assistant",
        text: TrimmedNonEmptyString.make(
          "Chromium 浏览器测试在第 4 项超时：悬浮菜单未在 200ms 内展开。",
        ),
      },
    ],
    laneAttention: {
      reason: "run_failed",
    },
  };

  const item4: BotRouterInboxItem = {
    id: "item-mbp-4",
    kind: "user_input",
    targetThreadId: THREAD_4,
    requestThreadId: THREAD_4,
    targetTitle: "升级 React Native Reanimated 动画配置",
    laneThreadId: null,
    summary: "Question waiting",
    detail: null,
    requestId: RuntimeRequestId.make("req-4"),
    createdAt: olderIso,
    resolvedAt: null,
    recentMessages: [
      {
        role: "assistant",
        text: TrimmedNonEmptyString.make(
          "新版原生手势库最低要求 iOS 17，如果仍需支持 iOS 16 需要降级回退方案。",
        ),
      },
    ],
    userInput: {
      requestId: RuntimeRequestId.make("req-4"),
      responseCapability: "live",
      questions: [
        {
          id: "q1",
          header: "iOS 版本",
          question: "是否保留 iOS 16 兼容分支？",
          options: [
            { label: "仅支持 iOS 17+", description: "" },
            { label: "保留 iOS 16 兼容", description: "" },
          ],
          multiSelect: false,
        },
      ],
    },
  };

  const targets: BotEnvironmentOverviewEntry[] = [
    {
      environmentId: ENV_GM5,
      label: "GM5pro",
      machineKind: "mac-studio",
      settings: gm5Settings,
      overview: {
        enabled: true,
        botThreadId: BOT_GM5,
        routerContextTokens: null,
        routerContextWindowTokens: null,
        totalBypassedEventCount: 0,
        totalEscalatedEventCount: 2,
        inboxItems: [item1, item3],
        lanes: [],
        updatedAt: nowIso,
      },
      loading: false,
      botName: "哈基米",
      effectivePetStyle: "pixel_cat",
    },
    {
      environmentId: ENV_CLOUD,
      label: "Cloud IDE",
      machineKind: "cloud",
      settings: cloudSettings,
      overview: {
        enabled: true,
        botThreadId: BOT_CLOUD,
        routerContextTokens: null,
        routerContextWindowTokens: null,
        totalBypassedEventCount: 0,
        totalEscalatedEventCount: 1,
        inboxItems: [item2],
        lanes: [],
        updatedAt: nowIso,
      },
      loading: false,
      botName: "七喜",
      effectivePetStyle: "dewey",
    },
    {
      environmentId: ENV_MBP,
      label: "MacBook Pro",
      machineKind: "laptop",
      settings: mbpSettings,
      overview: {
        enabled: true,
        botThreadId: BOT_MBP,
        routerContextTokens: null,
        routerContextWindowTokens: null,
        totalBypassedEventCount: 0,
        totalEscalatedEventCount: 1,
        inboxItems: [item4],
        lanes: [],
        updatedAt: nowIso,
      },
      loading: false,
      botName: "哈基米",
      effectivePetStyle: "pixel_cat",
    },
  ];

  mockState.botData = {
    targets,
    activeTarget: targets[0]!,
    placement: "composer_pet",
    effectivePetStyle: "pixel_cat",
    visualState: "stuck",
    aggregated: {
      needsYou: [
        {
          key: `${ENV_GM5}:${item1.id}`,
          environmentId: ENV_GM5,
          environmentLabel: "GM5pro",
          item: item1,
        },
        {
          key: `${ENV_CLOUD}:${item2.id}`,
          environmentId: ENV_CLOUD,
          environmentLabel: "Cloud IDE",
          item: item2,
        },
        {
          key: `${ENV_GM5}:${item3.id}`,
          environmentId: ENV_GM5,
          environmentLabel: "GM5pro",
          item: item3,
        },
        {
          key: `${ENV_MBP}:${item4.id}`,
          environmentId: ENV_MBP,
          environmentLabel: "MacBook Pro",
          item: item4,
        },
      ],
      updates: [],
      totalPendingCount: 4,
      totalUpdateCount: 0,
      hasDanger: true,
      totalRunningLaneCount: 0,
      byEnvironment: new Map([
        [
          ENV_GM5,
          {
            environmentId: ENV_GM5,
            environmentLabel: "GM5pro",
            pendingCount: 2,
            updateCount: 0,
            hasDanger: true,
            runningLaneCount: 0,
          },
        ],
        [
          ENV_CLOUD,
          {
            environmentId: ENV_CLOUD,
            environmentLabel: "Cloud IDE",
            pendingCount: 1,
            updateCount: 0,
            hasDanger: false,
            runningLaneCount: 0,
          },
        ],
        [
          ENV_MBP,
          {
            environmentId: ENV_MBP,
            environmentLabel: "MacBook Pro",
            pendingCount: 1,
            updateCount: 0,
            hasDanger: false,
            runningLaneCount: 0,
          },
        ],
      ]),
    },
    totalWorkingCount: 0,
    refreshAll: vi.fn(),
    refreshEnvironment: vi.fn(),
  };

  const makeTodo = (
    id: string,
    projectId: ProjectId,
    title: string,
    updatedAt: string,
  ): WorkItemSummary =>
    ({
      id: WorkItemId.make(id),
      projectId,
      title,
      status: "todo",
      priority: "P2",
      archived: false,
      version: 1,
      executionCount: 0,
      activeExecutionCount: 0,
      createdAt: updatedAt,
      updatedAt,
      sources: [],
      constraints: [],
      acceptanceCriteria: [],
    }) as unknown as WorkItemSummary;

  mockState.workItemsByEnv = new Map([
    [ENV_GM5, [makeTodo("todo-1", PROJ_T3CODE, "补齐 Bot 多环境自动路由单测覆盖", nowIso)]],
    [ENV_CLOUD, [makeTodo("todo-2", PROJ_BILLING, "核对预发环境 Redis 连接池上限", olderIso)]],
    [ENV_MBP, [makeTodo("todo-3", PROJ_MOBILE, "验证真机深色模式导航栏圆角", olderIso)]],
  ]);
}

describe("BotAmbientPanelContent multi-environment flows", () => {
  it("supports single-mode quick switch, multi-env Shift select with @bot auto-routing, and cross-env todos", async () => {
    setupMultiEnvironmentFixture();

    await using screen = await render(
      <SharedTooltipProvider>
        <div className="flex max-h-[min(80vh,44rem)] w-full max-w-2xl flex-col overflow-hidden">
          <BotAmbientPanelContent mode="sheet" onClose={closeBotAmbientSheet} />
        </div>
      </SharedTooltipProvider>,
      { locale: "zh" },
    );

    // 1. Multi-env single mode with always-visible 1 / 4 pager and online/offline summary
    await expect.element(screen.getByText("1 / 4")).toBeVisible();
    await expect.element(screen.getByText("3 在线")).toBeVisible();
    await expect.element(screen.getByText("1 离线")).toBeVisible();

    // 2. Open environment dropdown synced with sidebar
    await userEvent.click(screen.getByRole("button", { name: "切换环境" }));
    await expect.element(page.getByText("GPU-02")).toBeVisible();
    await userEvent.keyboard("{Escape}");

    // 3. Switch to List mode, select 3 sessions across 2 environments (GM5pro x2 + Cloud IDE x1)
    await userEvent.click(screen.getByRole("button", { name: "列表" }));
    await userEvent.click(screen.getByText("修复 apksim 边界单测并提交 PR").first());
    await userEvent.keyboard("{Shift>}");
    await userEvent.click(screen.getByText("优化暗色模式侧栏对比度").first());
    await userEvent.keyboard("{/Shift}");

    // Verify direct multi-env auto-route line before @bot
    await expect.element(screen.getByText("分别直发至各环境原会话")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "发送 (3)" })).toBeVisible();

    // 4. Type @哈基米 -> switches to per-environment Bot auto-routing
    const textarea = screen.getByRole("textbox", { name: "回复会话或发给 哈基米" });
    await userEvent.click(textarea);
    await userEvent.type(textarea, "@哈基米 统一跟进这三个阻塞项，修好后汇总给我");

    await expect.element(screen.getByText("GM5pro → 哈基米")).toBeVisible();
    await expect.element(screen.getByText("Cloud IDE → 七喜")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "路由给 2 个 Bot" })).toBeVisible();

    // Verify actual dispatch routes one grouped message to GM5pro Bot and one to Cloud IDE Bot
    await userEvent.click(screen.getByRole("button", { name: "路由给 2 个 Bot" }));
    expect(mockState.startTurnCalls).toHaveLength(2);
    expect(mockState.startTurnCalls.map((c) => [c.environmentId, c.input.threadId])).toEqual([
      [ENV_GM5, BOT_GM5],
      [ENV_CLOUD, BOT_CLOUD],
    ]);

    // 5. Clear session selection and switch to To-do list tab with 3 cross-environment todos
    await userEvent.click(screen.getByRole("button", { name: "清空" }));
    await userEvent.click(screen.getByRole("tab", { name: /待办清单/ }));
    await expect.element(screen.getByText("补齐 Bot 多环境自动路由单测覆盖")).toBeVisible();
    await expect.element(screen.getByText("核对预发环境 Redis 连接池上限")).toBeVisible();
    await expect.element(screen.getByText("验证真机深色模式导航栏圆角")).toBeVisible();
  });

  it("persists quick-invoke drafts per invoking thread, clears on send, and prunes expired drafts on reopen", async () => {
    setupMultiEnvironmentFixture();
    let nowMs = 1_700_000_000_000;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    const renderPanel = () =>
      render(
        <SharedTooltipProvider>
          <div className="flex max-h-[min(80vh,44rem)] w-full max-w-2xl flex-col overflow-hidden">
            <BotAmbientPanelContent mode="sheet" onClose={closeBotAmbientSheet} />
          </div>
        </SharedTooltipProvider>,
        { locale: "zh" },
      );

    // 1. Open from Thread 1, type a draft, close (unmount), and reopen -> draft is restored
    mockState.shownTarget = {
      kind: "server",
      threadRef: { environmentId: ENV_GM5, threadId: THREAD_1 },
    };
    {
      await using screen = await renderPanel();
      const textarea = screen.getByRole("textbox", { name: "回复会话或发给 哈基米" });
      await userEvent.click(textarea);
      await userEvent.type(textarea, "会话1未发送草稿");
      await expect.element(textarea).toHaveValue("会话1未发送草稿");
    }

    // 2. Open from Thread 2 -> separate empty draft; type Thread 2 draft
    mockState.shownTarget = {
      kind: "server",
      threadRef: { environmentId: ENV_GM5, threadId: THREAD_2 },
    };
    {
      await using screen = await renderPanel();
      const textarea = screen.getByRole("textbox", { name: "回复会话或发给 哈基米" });
      await expect.element(textarea).toHaveValue("");
      await userEvent.click(textarea);
      await userEvent.type(textarea, "会话2独立草稿");
      await expect.element(textarea).toHaveValue("会话2独立草稿");
    }

    // 3. Return to Thread 1 (restored) and send -> Thread 1 draft clears while Thread 2 draft remains
    mockState.shownTarget = {
      kind: "server",
      threadRef: { environmentId: ENV_GM5, threadId: THREAD_1 },
    };
    {
      await using screen = await renderPanel();
      const textarea = screen.getByRole("textbox", { name: "回复会话或发给 哈基米" });
      await expect.element(textarea).toHaveValue("会话1未发送草稿");
      await userEvent.click(textarea);
      await userEvent.keyboard("{Enter}");
      await expect.element(textarea).toHaveValue("");
      expect(mockState.startTurnCalls).toHaveLength(1);
    }

    // 4. Unpromoted draft route resolves its reserved thread ref without infinite re-renders
    const draftId = DraftId.make("draft:ambient-test");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENV_GM5, PROJ_T3CODE), draftId, {
        threadId: THREAD_3,
      });
    mockState.shownTarget = { kind: "draft", draftId };
    {
      await using screen = await renderPanel();
      const textarea = screen.getByRole("textbox", { name: "回复会话或发给 哈基米" });
      await userEvent.click(textarea);
      await userEvent.type(textarea, "草稿路由持久化文本");
      await expect.element(textarea).toHaveValue("草稿路由持久化文本");
    }
    // After the draft promotes to THREAD_3, the same quick-invoke draft stays attached.
    mockState.shownTarget = {
      kind: "server",
      threadRef: { environmentId: ENV_GM5, threadId: THREAD_3 },
    };
    {
      await using screen = await renderPanel();
      const textarea = screen.getByRole("textbox", { name: "回复会话或发给 哈基米" });
      await expect.element(textarea).toHaveValue("草稿路由持久化文本");
    }

    // 5. Advance past 24h and reopen via toggleBotAmbientSheet -> expired drafts are pruned
    nowMs += 24 * 60 * 60 * 1000;
    closeBotAmbientSheet();
    toggleBotAmbientSheet();
    closeBotAmbientSheet();
    expect(localStorage.getItem(BOT_QUICK_INVOKE_DRAFTS_STORAGE_KEY)).toBeNull();
  });
});
