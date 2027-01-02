import type { ScopedBotRouterInboxItem } from "@t3tools/client-runtime/bot-inbox";
import {
  EnvironmentId,
  PositiveInt,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  WorkItemId,
  type BotRouterInboxItem,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { BotDecisionItem, BotSettledReceiptRow } from "./BotDecisionItem";
import {
  scopedInboxKey,
  type MultiEnvBotInboxActions,
  type MultiEnvBotInboxPermissions,
  type MultiEnvBotSettledReceipt,
} from "./useMultiEnvBotInboxActions";

const ENV_A = EnvironmentId.make("env-mac");
const ENV_B = EnvironmentId.make("env-linux");
const THREAD_A1 = ThreadId.make("thread-a1");
const THREAD_A2 = ThreadId.make("thread-a2");
const THREAD_B1 = ThreadId.make("thread-b1");

const FULL_PERMS: MultiEnvBotInboxPermissions = {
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
};

const READONLY_PERMS: MultiEnvBotInboxPermissions = {
  canAct: false,
  canDismiss: false,
  canMutateWorkItem: false,
  canRefreshDelivery: false,
  canCreateMcm: false,
  canSkipRelease: false,
  canConfirmIssueCreate: false,
  canActOnTriage: false,
  canRespondToRuntimeRequest: false,
  canManageSupervision: false,
};

function makeApprovalScopedItem(input: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly id: string;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly prompt: string;
}): ScopedBotRouterInboxItem {
  const requestId = RuntimeRequestId.make(`req-${input.id}`);
  const item: BotRouterInboxItem = {
    id: input.id,
    kind: "approval",
    targetThreadId: input.threadId,
    requestThreadId: input.threadId,
    targetTitle: input.title,
    laneThreadId: null,
    summary: `Run ${input.prompt.slice(0, 24)}`,
    detail: null,
    requestId,
    createdAt: "2026-12-27T01:00:00.000Z",
    resolvedAt: null,
    approval: {
      requestId,
      requestKind: "command",
      prompt: input.prompt,
      responseCapability: "live",
    },
  };
  return {
    key: scopedInboxKey(input.environmentId, input.id),
    environmentId: input.environmentId,
    environmentLabel: input.environmentLabel,
    item,
  };
}

function makeDeliverySyncErrorScopedItem(): ScopedBotRouterInboxItem {
  const item: BotRouterInboxItem = {
    id: "delivery-sync-error",
    kind: "delivery_attention",
    targetThreadId: null,
    targetTitle: "Deliver feature",
    laneThreadId: null,
    summary: "Delivery sync failed",
    detail: "Could not verify deployment of PR #22: commit abcdef1 reverted it.",
    requestId: null,
    createdAt: "2026-12-27T01:00:00.000Z",
    resolvedAt: null,
    delivery: {
      workItemId: WorkItemId.make("wi-1"),
      projectId: ProjectId.make("project-1"),
      workItemVersion: 2,
      scopeRevision: 1,
      provider: "meituan",
      issueId: "1",
      issueUrl: "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/1",
      repository: "123",
      reason: "sync_error",
      progress: "awaiting_plan",
      requiredPullRequests: 1,
      mergedPullRequests: 1,
      changedServices: 1,
      releasedServices: 0,
      canConfirmScope: false,
      canRefreshDelivery: true,
      canCreateMcm: true,
      canSkipRelease: false,
      errorDetail: "Could not verify deployment of PR #22: commit abcdef1 reverted it.",
    },
  };
  return {
    key: scopedInboxKey(ENV_A, item.id),
    environmentId: ENV_A,
    environmentLabel: "Mac Studio",
    item,
  };
}

function makeDeliveryAwaitingPlanScopedItem(): ScopedBotRouterInboxItem {
  const item: BotRouterInboxItem = {
    id: "delivery-awaiting-plan",
    kind: "delivery_attention",
    targetThreadId: null,
    targetTitle: "Deliver feature",
    laneThreadId: null,
    summary: "All pull requests merged",
    detail: "Create or bind an MCM release plan to release the changed services.",
    requestId: null,
    createdAt: "2026-12-27T01:00:00.000Z",
    resolvedAt: null,
    delivery: {
      workItemId: WorkItemId.make("wi-2"),
      projectId: ProjectId.make("project-1"),
      workItemVersion: 3,
      scopeRevision: 1,
      provider: "meituan",
      issueId: "2",
      issueUrl: "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/2",
      repository: "123",
      reason: "awaiting_plan",
      progress: "awaiting_plan",
      requiredPullRequests: 1,
      mergedPullRequests: 1,
      changedServices: 1,
      releasedServices: 0,
      canConfirmScope: false,
      canRefreshDelivery: true,
      canCreateMcm: true,
      canSkipRelease: false,
      errorDetail: null,
    },
  };
  return {
    key: scopedInboxKey(ENV_A, item.id),
    environmentId: ENV_A,
    environmentLabel: "Mac Studio",
    item,
  };
}

function makeActions(overrides?: Partial<MultiEnvBotInboxActions>): MultiEnvBotInboxActions {
  return {
    busyByKey: {},
    pausingKey: null,
    busyGroupKeys: new Set(),
    clearingAllUpdates: false,
    receiptsByKey: {},
    settledReceipts: [],
    actionGuardActive: false,
    guardOnItemSwitch: vi.fn(),
    permissionsFor: (envId) => (envId === ENV_A ? FULL_PERMS : READONLY_PERMS),
    approve: vi.fn(async () => {}),
    decline: vi.fn(async () => {}),
    answerUserInput: vi.fn(async () => {}),
    performWatchdogAction: vi.fn(async () => {}),
    muteThread: vi.fn(async () => {}),
    pauseSupervision: vi.fn(async () => {}),
    dismiss: vi.fn(async () => {}),
    dismissGroup: vi.fn(async () => {}),
    dismissAllUpdates: vi.fn(async () => {}),
    confirmScope: vi.fn(async () => {}),
    refreshDeliveryStatus: vi.fn(async () => {}),
    confirmCreate: vi.fn(async () => {}),
    createMcm: vi.fn(async () => {}),
    skipRelease: vi.fn(async () => {}),
    runTriageAction: vi.fn(async () => {}),
    viewRequirement: vi.fn(),
    openThread: vi.fn(),
    openLane: vi.fn(),
    resolvePrimaryAction: vi.fn(() => null),
    ...overrides,
  };
}

describe("BotDecisionItem safety and multi-machine guardrails", () => {
  it("isolates permissions per machine, blocks blind approval on truncated previews, and routes approval to the owning item", async () => {
    const safeItemA = makeApprovalScopedItem({
      environmentId: ENV_A,
      environmentLabel: "Mac Studio",
      id: "safe-a",
      threadId: THREAD_A1,
      title: "Run unit tests",
      prompt: "vp test run src/math.test.ts",
    });
    const truncatedItemA = makeApprovalScopedItem({
      environmentId: ENV_A,
      environmentLabel: "Mac Studio",
      id: "trunc-a",
      threadId: THREAD_A2,
      title: "Run long deploy script",
      prompt: `sh -c "${"x".repeat(1650)}"`,
    });
    const readonlyItemB = makeApprovalScopedItem({
      environmentId: ENV_B,
      environmentLabel: "Linux GPU",
      id: "readonly-b",
      threadId: THREAD_B1,
      title: "Restart GPU worker",
      prompt: "systemctl restart worker",
    });
    const actions = makeActions();

    await using screen = await render(
      <div>
        <BotDecisionItem
          scopedItem={safeItemA}
          index={0}
          actions={actions}
          existingLaneKeys={new Set()}
          projectTitle="t3code"
          branch="feature/bot-ui"
          showEnvironment
          density="compact"
        />
        <BotDecisionItem
          scopedItem={truncatedItemA}
          index={1}
          actions={actions}
          existingLaneKeys={new Set()}
          projectTitle="t3code"
          branch="main"
          showEnvironment
          density="compact"
        />
        <BotDecisionItem
          scopedItem={readonlyItemB}
          index={2}
          actions={actions}
          existingLaneKeys={new Set()}
          projectTitle="gpu-worker"
          branch="main"
          showEnvironment
          density="compact"
        />
      </div>,
    );

    // Machine A safe command renders Allow once and routes strictly to safeItemA.
    const allowButtons = screen.getByRole("button", { name: "Allow once" });
    await expect.element(allowButtons).toBeVisible();
    await userEvent.click(allowButtons);
    expect(actions.approve).toHaveBeenCalledTimes(1);
    expect(actions.approve).toHaveBeenCalledWith(safeItemA);

    // Truncated preview hides Allow once, shows truncation warning, and links to the original thread.
    await expect
      .element(screen.getByText(/Direct approval is disabled to prevent blind approval/i))
      .toBeVisible();
    const inspectButtons = screen.getByRole("button", { name: "Open thread to inspect" });
    await expect.element(inspectButtons.first()).toBeVisible();

    // Machine B lacks runtime-operate permission and must not show Allow once.
    await expect
      .element(screen.getByText(/cannot be approved directly from this view/i))
      .toBeVisible();
  });

  it("disables mutating controls while the 300ms switch guard is active and renders folded receipts with privacy attributes", async () => {
    const safeItemA = makeApprovalScopedItem({
      environmentId: ENV_A,
      environmentLabel: "Mac Studio",
      id: "guarded-a",
      threadId: THREAD_A1,
      title: "Run lint",
      prompt: "vp run check",
    });
    const actions = makeActions({ actionGuardActive: true });
    const receipt: MultiEnvBotSettledReceipt = {
      id: "receipt-1",
      key: safeItemA.key,
      environmentId: ENV_A,
      environmentLabel: "Mac Studio",
      itemId: safeItemA.item.id,
      actionKind: "approve",
      actionLabel: "Allowed",
      subject: "Run lint",
      targetTitle: "Run lint",
      targetThreadId: THREAD_A1,
      settledAt: Date.parse("2026-12-27T02:34:00.000Z"),
      afterKey: null,
      suppressPending: true,
      itemCreatedAt: safeItemA.item.createdAt,
    };

    await using screen = await render(
      <div>
        <BotDecisionItem
          scopedItem={safeItemA}
          index={0}
          actions={actions}
          existingLaneKeys={new Set()}
          projectTitle="t3code"
          branch="main"
          showEnvironment
          density="editorial"
        />
        <BotSettledReceiptRow receipt={receipt} showEnvironment density="editorial" />
      </div>,
    );

    await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Decline" })).toBeDisabled();
    await expect.element(screen.getByText("Allowed")).toBeVisible();
    expect(
      screen.container.querySelector('[data-bot-settled-receipt-key="env-mac:guarded-a"]'),
    ).not.toBeNull();
  });

  it("clicking the secondary Create MCM action on a sync_error delivery card calls createMcm", async () => {
    const scopedItem = makeDeliverySyncErrorScopedItem();
    const actions = makeActions({
      resolvePrimaryAction: vi.fn(() => ({
        kind: "refresh_delivery" as const,
        label: "Refresh delivery",
        busy: false,
        disabled: false,
        run: vi.fn(),
      })),
    });

    await using screen = await render(
      <BotDecisionItem
        scopedItem={scopedItem}
        index={0}
        actions={actions}
        existingLaneKeys={new Set()}
        projectTitle="t3code"
        branch="main"
        showEnvironment
        density="compact"
      />,
    );

    await expect.element(screen.getByRole("button", { name: "Refresh delivery" })).toBeVisible();
    const createMcmButton = screen.getByRole("button", { name: "Create MCM" });
    await expect.element(createMcmButton).toBeVisible();
    await userEvent.click(createMcmButton);
    expect(actions.createMcm).toHaveBeenCalledTimes(1);
    expect(actions.createMcm).toHaveBeenCalledWith(scopedItem);
  });

  it("asks the operator to create or bind an MCM release plan for awaiting_plan deliveries", async () => {
    const scopedItem = makeDeliveryAwaitingPlanScopedItem();
    const actions = makeActions();

    await using screen = await render(
      <BotDecisionItem
        scopedItem={scopedItem}
        index={0}
        actions={actions}
        existingLaneKeys={new Set()}
        projectTitle="t3code"
        branch="main"
        showEnvironment
        density="compact"
      />,
    );

    await expect.element(screen.getByText("Create or bind an MCM release plan?")).toBeVisible();
  });

  it("renders a localized, actionable PR blocker card without branch noise in Chinese", async () => {
    const laneThreadId = ThreadId.make("bot:lane:thread-a1");
    const item: BotRouterInboxItem = {
      id: "lane-pr-blocker",
      kind: "lane_attention",
      targetThreadId: THREAD_A1,
      targetTitle: "修复 apksim 上游问题并提交 Issue 与 PR",
      laneThreadId,
      summary:
        'Pull request aglose/apksim#1673 on "修复 apksim 上游问题并提交 Issue 与 PR" still needs human intervention after auto-remediation: CI checks failing',
      detail: "aglose/apksim#1673",
      requestId: null,
      createdAt: "2026-12-27T01:00:00.000Z",
      resolvedAt: null,
      laneAttention: {
        reason: "pr_blocker",
        prRef: TrimmedNonEmptyString.make("aglose/apksim#1673"),
        prUrl: TrimmedNonEmptyString.make("https://github.com/aglose/apksim/pull/1673"),
        prNumber: PositiveInt.make(1673),
        prFaults: ["failing"],
      },
    };
    const scopedItem: ScopedBotRouterInboxItem = {
      key: scopedInboxKey(ENV_A, item.id),
      environmentId: ENV_A,
      environmentLabel: "GM5pro",
      item,
    };
    const actions = makeActions();

    await using screen = await render(
      <BotDecisionItem
        scopedItem={scopedItem}
        actions={actions}
        existingLaneKeys={new Set([`${ENV_A}:${String(laneThreadId)}`])}
        projectTitle="apksim"
        branch="fix/clip-bounds-matrix-and-autofill-bounds"
        pullRequestRef="aglose/apksim#1673"
        pullRequestUrl="https://github.com/aglose/apksim/pull/1673"
        showEnvironment
        environmentMachineKind="mac-studio"
        density="compact"
      />,
      { locale: "zh" },
    );

    const envTag = screen.container.querySelector<HTMLElement>("[data-bot-environment-tag]");
    expect(envTag).not.toBeNull();
    expect(envTag?.getAttribute("data-machine-kind")).toBe("mac-studio");
    expect(envTag?.querySelector("svg")).not.toBeNull();
    expect(envTag?.textContent).toContain("GM5pro");

    await expect.element(screen.getByText("PR 异常")).toBeVisible();
    await expect
      .element(screen.getByText("PR #1673 自动修复后 CI 仍失败，需要你介入处理"))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("still needs human intervention");
    expect(screen.container.textContent).not.toContain(
      "fix/clip-bounds-matrix-and-autofill-bounds",
    );

    const openThreadButton = screen.getByRole("button", { name: "打开会话处理" });
    await expect.element(openThreadButton).toBeVisible();
    await userEvent.click(openThreadButton);
    expect(actions.openThread).toHaveBeenCalledWith(ENV_A, THREAD_A1);

    const prLink = screen.getByRole("link", { name: /查看合并请求/ });
    await expect
      .element(prLink)
      .toHaveAttribute("href", "https://github.com/aglose/apksim/pull/1673");

    const logButton = screen.getByRole("button", { name: "督导记录" });
    await userEvent.click(logButton);
    expect(actions.openLane).toHaveBeenCalledWith(ENV_A, laneThreadId);
  });

  it("renders inline recent messages and supports card selection without intercepting action buttons", async () => {
    const item: BotRouterInboxItem = {
      id: "lane-inline-reply",
      kind: "lane_attention",
      targetThreadId: THREAD_A1,
      targetTitle: "修复矩阵边界单测",
      laneThreadId: null,
      summary: "CI checks failing",
      detail: null,
      requestId: null,
      createdAt: "2026-12-27T01:00:00.000Z",
      resolvedAt: null,
      recentMessages: [
        { role: "user", text: "帮我检查 matrix_bounds_test 为什么挂了" },
        { role: "assistant", text: "CI 在 matrix_bounds_test.cpp:142 断言失败，需要确认边界值。" },
      ],
      laneAttention: {
        reason: "pr_blocker",
        prRef: "aglose/apksim#1673",
        prNumber: PositiveInt.make(1673),
        prFaults: ["failing"],
      },
    };
    const scopedItem: ScopedBotRouterInboxItem = {
      key: scopedInboxKey(ENV_A, item.id),
      environmentId: ENV_A,
      environmentLabel: "GM5pro",
      item,
    };
    const actions = makeActions();
    const onSelect = vi.fn();

    await using screen = await render(
      <BotDecisionItem
        scopedItem={scopedItem}
        actions={actions}
        existingLaneKeys={new Set()}
        projectTitle="apksim"
        showEnvironment
        environmentMachineKind="mac-studio"
        density="compact"
        inlineReplyAvailable
        selectable
        selected
        onSelect={onSelect}
      />,
      { locale: "zh" },
    );

    const recentRail = screen.container.querySelector<HTMLElement>("[data-bot-recent-messages]");
    expect(recentRail).not.toBeNull();
    expect(recentRail?.textContent).toContain("你");
    expect(recentRail?.textContent).toContain("帮我检查 matrix_bounds_test 为什么挂了");
    expect(recentRail?.textContent).toContain("智能体");
    expect(recentRail?.textContent).toContain("matrix_bounds_test.cpp:142");

    // In inline-reply mode, the primary "打开会话处理" button yields to a quiet "打开会话" action.
    expect(screen.container.textContent).not.toContain("打开会话处理");
    const openBtn = screen.getByRole("button", { name: "打开会话" });
    await userEvent.click(openBtn);
    expect(actions.openThread).toHaveBeenCalledWith(ENV_A, THREAD_A1);
    expect(onSelect).not.toHaveBeenCalled();

    // Clicking the card body selects it for replying.
    await userEvent.click(screen.getByText("修复矩阵边界单测"));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("renders decision_needed design and plan cards with focused CTAs, dismiss, and no supervision log button", async () => {
    const designItem: ScopedBotRouterInboxItem = {
      key: scopedInboxKey(ENV_A, "decision-design"),
      environmentId: ENV_A,
      environmentLabel: "Mac Studio",
      item: {
        id: "decision-design",
        kind: "decision_needed",
        targetThreadId: THREAD_A1,
        targetTitle: "会话切换时突出显示上一条会话的界面方案与实验开关",
        laneThreadId: ThreadId.make("bot-lane:thread-a1"),
        summary: "请选择高亮样式方案并确认是否适配移动端",
        detail: "确认后即可开始实现",
        requestId: null,
        createdAt: "2026-12-27T01:00:00.000Z",
        resolvedAt: null,
        decision: {
          source: "assistant_message",
          hasRenderedArtifact: true,
        },
      },
    };
    const planItem: ScopedBotRouterInboxItem = {
      key: scopedInboxKey(ENV_A, "decision-plan"),
      environmentId: ENV_A,
      environmentLabel: "Mac Studio",
      item: {
        id: "decision-plan",
        kind: "decision_needed",
        targetThreadId: THREAD_A2,
        targetTitle: "优化侧边栏性能",
        laneThreadId: null,
        summary: "侧边栏虚拟列表优化方案",
        detail: null,
        requestId: null,
        createdAt: "2026-12-27T01:00:00.000Z",
        resolvedAt: null,
        decision: {
          source: "proposed_plan",
        },
      },
    };
    const actions = makeActions();

    await using screen = await render(
      <div>
        <BotDecisionItem
          scopedItem={designItem}
          actions={actions}
          existingLaneKeys={new Set([`${ENV_A}:bot-lane:thread-a1`])}
          projectTitle="t3code"
          showEnvironment
          density="compact"
        />
        <BotDecisionItem
          scopedItem={planItem}
          actions={actions}
          existingLaneKeys={new Set()}
          projectTitle="t3code"
          showEnvironment
          density="compact"
        />
      </div>,
      { locale: "zh" },
    );

    expect(screen.container.textContent).toContain("设计拍板");
    expect(screen.container.textContent).toContain("计划确认");
    expect(screen.container.textContent).not.toContain("监督日志");

    await userEvent.click(screen.getByRole("button", { name: "查看设计稿并回复" }));
    expect(actions.openThread).toHaveBeenCalledWith(ENV_A, THREAD_A1);

    await userEvent.click(screen.getByRole("button", { name: "查看计划" }));
    expect(actions.openThread).toHaveBeenCalledWith(ENV_A, THREAD_A2);

    const dismissButtons = screen.getByRole("button", { name: "忽略" }).all();
    await userEvent.click(dismissButtons[0]!);
    expect(actions.dismiss).toHaveBeenCalledWith(designItem);
  });
});
