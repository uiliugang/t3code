// oxlint-disable t3code/no-mock-soup-in-tests -- renders the Bot details popover and review guard against mocked environment queries and commands, matching the existing bot browser tests.
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type BotRouterInboxItem,
  type BotRouterOverviewSnapshot,
  type BotSupervisionLaneSummary,
  type BotWatchdogSnapshot,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { BotMemoryInstructionsPanel, type BotMemoryTab } from "./BotMemoryInstructionsPanel";
import { BotMissionFallbackPopover, type BotMissionDetailsView } from "./BotMissionDetailsCard";
import { BotReviewView } from "./BotReviewView";
import { BotRouterHeaderTrailing, BotRouterOverflowMenu } from "./BotRouterHeader";
import { useBotInboxActions } from "./useBotInboxActions";
import "../../index.css";

const ENV = EnvironmentId.make("env:test");
const PROJECT_ID = ProjectId.make("proj:1");
const THREAD_ID = ThreadId.make("thread:work");
const BOT_THREAD_ID = ThreadId.make("thread:bot");
const NOW = Date.parse("2026-12-16T12:00:00Z");

const state = vi.hoisted(() => ({
  overview: null as BotRouterOverviewSnapshot | null,
  watchdog: null as BotWatchdogSnapshot | null,
  workItems: [] as ReadonlyArray<WorkItemSummary>,
  shellThreads: [] as ReadonlyArray<EnvironmentThreadShell>,
  lanes: [] as ReadonlyArray<BotSupervisionLaneSummary>,
  projects: [] as unknown[],
  configs: new Map() as ReadonlyMap<string, unknown>,
  settings: null as Record<string, unknown> | null,
  memoryContent: "- Remember the deploy checklist\n",
  laneContract: null as string | null,
  canActOnTriage: true,
  commands: {} as Record<string, ReturnType<typeof vi.fn>>,
  toasts: [] as unknown[],
  refreshOverview: vi.fn(),
  refreshWatchdog: vi.fn(),
  refreshWorkItems: vi.fn(),
  queueBotHandoff: vi.fn(),
  updateBotSupervision: vi.fn(async (..._args: unknown[]) => ({ _tag: "Success", value: {} })),
  navigate: vi.fn(),
  onOpenLane: vi.fn(),
}));

vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => state.navigate,
}));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: ((atom: { readonly kind?: string }) =>
    atom?.kind === "actOnTriage" ? state.canActOnTriage : true) as never,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useServerConfigs: (() => state.configs) as never,
  useProjects: (() => state.projects) as never,
  useQuietThreadShells: (() => state.shellThreads) as never,
}));
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: ((atom: { readonly __kind?: string } | null) => {
    const base = {
      dataUpdatedAt: 1,
      error: null as string | null,
      failure: null,
      isPending: false,
      isSuccess: true,
      refresh: () => {},
    };
    if (atom?.__kind === "watchdog") {
      return { ...base, data: state.watchdog, refresh: state.refreshWatchdog };
    }
    if (atom?.__kind === "workItems") {
      return {
        ...base,
        data: { items: state.workItems },
        refresh: state.refreshWorkItems,
      };
    }
    if (atom?.__kind === "laneRead") {
      return {
        ...base,
        data: state.laneContract === null ? null : { exists: true, content: state.laneContract },
      };
    }
    if (atom?.__kind === "memory") {
      return {
        ...base,
        data: {
          exists: true,
          content: state.memoryContent,
          updatedAt: "2026-01-01T00:00:00Z",
          revision: "rev-1",
        },
      };
    }
    return { ...base, data: null, isPending: false };
  }) as never,
}));
vi.mock(import("../../state/server"), async (importOriginal) => {
  const token = (kind: string) => ({ kind, permissionAtom: () => ({ kind }) });
  const query = (kind: string) => () => ({ __kind: kind });
  return {
    ...(await importOriginal()),
    serverEnvironment: {
      botWatchdogSnapshot: query("watchdog"),
      workItemsLive: query("workItems"),
      botLaneRead: query("laneRead"),
      botMemory: query("memory"),
      botMemoryUpdate: token("memoryUpdate"),
      botMemoryList: query("memoryList"),
      botMemoryMutate: token("memoryMutate"),
      botWatchdogAction: token("watchdogAction"),
      botRouterDismissInboxItem: token("dismissInboxItem"),
      botRouterDismissInboxItems: token("dismissInboxItems"),
      mutateWorkItem: {
        ...token("mutateWorkItem"),
        permissionAtom: () => ({ kind: "mutateWorkItem" }),
      },
      refreshWorkItemDelivery: token("refreshWorkItemDelivery"),
      createWorkItemMcmPlan: token("createWorkItemMcmPlan"),
      botRouterConfirmIssueCreate: token("confirmIssueCreate"),
      botRouterActOnTriage: token("actOnTriage"),
      updateSettings: token("updateSettings"),
      settingsValueAtom: () => ({ kind: "settingsValue" }),
    } as never,
  };
});
vi.mock(import("../../state/threads"), async (importOriginal) => ({
  ...(await importOriginal()),
  threadEnvironment: {
    respondToApproval: { kind: "respondToApproval" },
    respondToUserInput: { kind: "respondToUserInput" },
  } as never,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (resource: { readonly kind?: string }) =>
    state.commands[resource.kind ?? ""] ?? vi.fn(async () => ({ _tag: "Success" })),
}));
vi.mock(import("../../lib/botHandoff"), async (importOriginal) => ({
  ...(await importOriginal()),
  queueBotHandoff: (...args: unknown[]) => state.queueBotHandoff(...args),
}));
vi.mock("../../lib/botSupervisionUpdates", () => ({
  updateBotSupervision: (...args: unknown[]) => state.updateBotSupervision(...args),
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: (toast: unknown) => state.toasts.push(toast) },
  stackedThreadToast: (toast: unknown) => toast,
}));

function settings(overrides: Record<string, unknown> = {}) {
  return {
    botEnabled: true,
    botThreadId: null,
    botName: "Bot",
    botIcon: "cat",
    botGlobalSupervision: true,
    botExcludedThreadIds: [],
    botWatchedThreadIds: [],
    botCustomInstructions: "Always keep changes small.",
    ...overrides,
  };
}

function threadShell(overrides: Partial<EnvironmentThreadShell> = {}): EnvironmentThreadShell {
  return {
    environmentId: ENV,
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Running lane work",
    branch: "lg/feat",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
    handoff: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    source: { status: "running", pendingBackgroundTasks: [] },
    pullRequests: [],
    updatedAt: new Date(NOW).toISOString(),
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

function watchdogSnapshot(
  targets: ReadonlyArray<unknown>,
  botTarget: unknown = null,
): BotWatchdogSnapshot {
  return {
    enabled: true,
    tier1IntervalSeconds: 45,
    botTarget,
    targets,
    logs: [],
    updatedAt: new Date(NOW).toISOString(),
    tier2Enabled: false,
  } as unknown as BotWatchdogSnapshot;
}

function overview(items: ReadonlyArray<BotRouterInboxItem>): BotRouterOverviewSnapshot {
  return {
    enabled: true,
    botThreadId: BOT_THREAD_ID,
    routerContextTokens: 100,
    routerContextWindowTokens: 200000,
    totalBypassedEventCount: 0,
    totalEscalatedEventCount: 0,
    inboxItems: items,
    lanes: state.lanes,
    updatedAt: new Date(NOW).toISOString(),
  } as unknown as BotRouterOverviewSnapshot;
}

function approvalItem(): BotRouterInboxItem {
  return {
    id: "approval:1",
    kind: "approval",
    targetThreadId: THREAD_ID,
    targetTitle: "Release candidate",
    laneThreadId: null,
    summary: "Waiting for approval to run the release command.",
    detail: null,
    requestId: "req-1",
    createdAt: new Date(NOW - 5 * 60 * 1000).toISOString(),
    resolvedAt: null,
    requestThreadId: THREAD_ID,
    approval: {
      requestId: "req-1",
      requestKind: "command_execution",
      prompt: "rm -rf /tmp/dist && pnpm build",
      responseCapability: "live",
      options: [
        { decision: "accept", label: "Allow" },
        { decision: "acceptForSession", label: "Allow for session" },
      ],
    },
  } as unknown as BotRouterInboxItem;
}

function questionItem(): BotRouterInboxItem {
  return {
    id: "question:1",
    kind: "user_input",
    targetThreadId: THREAD_ID,
    targetTitle: "Deploy the build",
    laneThreadId: null,
    summary: "Asked a question about the deploy target.",
    detail: null,
    requestId: "req-2",
    createdAt: new Date(NOW - 11 * 60 * 1000).toISOString(),
    resolvedAt: null,
    requestThreadId: THREAD_ID,
    userInput: {
      requestId: "req-2",
      responseCapability: "live",
      questions: [
        {
          id: "q1",
          header: "Environment",
          question: "Which environment should I deploy to?",
          multiSelect: false,
          options: [
            { label: "Staging", description: "Deploy to staging", value: "staging" },
            { label: "Production", description: "Deploy to production", value: "prod" },
          ],
        },
      ],
    },
  } as unknown as BotRouterInboxItem;
}

function reset(overrides: { readonly settings?: Record<string, unknown> } = {}) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  state.settings = settings(overrides.settings);
  state.overview = overview([]);
  state.watchdog = watchdogSnapshot([]);
  state.workItems = [];
  state.shellThreads = [];
  state.lanes = [];
  state.projects = [
    {
      environmentId: ENV,
      id: PROJECT_ID,
      title: "Project One",
      workspaceRoot: "/repo",
      isScratch: false,
      archivedAt: null,
    },
  ];
  state.configs = new Map([[ENV, { settings: state.settings, workItems: true }]]);
  state.memoryContent = "- Remember the deploy checklist\n";
  state.laneContract = null;
  state.canActOnTriage = true;
  state.commands = {};
  state.toasts = [];
  state.refreshOverview.mockClear();
  state.refreshWatchdog.mockClear();
  state.refreshWorkItems.mockClear();
  state.queueBotHandoff.mockClear();
  state.updateBotSupervision.mockClear();
  state.navigate.mockClear();
  state.onOpenLane.mockClear();
}

function FallbackPopoverHarness({
  environmentId,
}: {
  readonly environmentId?: EnvironmentId | undefined;
}) {
  const headerRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<BotMissionDetailsView>("mission");
  const [memoryTab, setMemoryTab] = useState<BotMemoryTab>("memory");
  const inbox = useBotInboxActions({
    environmentId: ENV,
    overview: state.overview,
    onRefresh: () => state.refreshOverview(),
  });
  return (
    <div>
      <div ref={headerRef} className="flex items-center justify-between gap-2 p-2">
        <div className="flex items-center gap-1">
          <BotRouterOverflowMenu
            environmentId={environmentId}
            onOpenMemory={() => {
              setView("memory");
              setOpen(true);
            }}
            onOpenWatchdog={() => {}}
          />
          <BotRouterHeaderTrailing
            missionPanelOpen={open}
            pendingCount={inbox.buckets.needsYou.length}
            hasDanger={inbox.badge.danger}
            onToggleMissionPanel={() => {
              setView("mission");
              setOpen((current) => !current);
            }}
          />
        </div>
      </div>
      <BotMissionFallbackPopover
        environmentId={ENV}
        anchor={headerRef}
        open={open}
        onOpenChange={setOpen}
        details={{
          runtime: {
            botName: "Bot",
            onRetryOverview: () => state.refreshOverview(),
            inbox,
            lanes: state.lanes,
            onOpenLane: (laneThreadId) => state.onOpenLane(laneThreadId),
          },
          view,
          memoryTab,
          onViewChange: setView,
          onMemoryTabChange: setMemoryTab,
        }}
      />
    </div>
  );
}

it("renders the slim Watching rail inside the details popover, expands row controls, and switches to memory via the overflow menu", async () => {
  reset();
  state.shellThreads = [threadShell()];
  await using screen = await render(<FallbackPopoverHarness />);
  const headerToggleTrigger = screen.container.querySelector<HTMLButtonElement>(
    'button[data-bot-details-trigger][aria-label="Toggle mission panel"]',
  )!;

  await userEvent.click(headerToggleTrigger);
  const dialog = page.getByRole("dialog", { name: "Thread details" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText("Running lane work")).toBeVisible();
  expect(dialog.getByRole("switch", { name: "Supervision scope" }).query()).toBeNull();

  await userEvent.click(dialog.getByRole("button", { name: "Show details" }));
  await expect.element(dialog.getByRole("button", { name: "Pause supervision" })).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "More Bot options" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Memory & instructions" }));
  await expect.element(dialog.getByText("Remember the deploy checklist")).toBeVisible();
  await userEvent.click(dialog.getByRole("button", { name: "Back" }));
  await expect.element(dialog.getByText("Running lane work")).toBeVisible();
});

it("renders Memory & instructions as a panel, switches tabs, and returns via Back", async () => {
  reset();
  const onBack = vi.fn();
  await using _screen = await render(
    <BotMemoryInstructionsPanel environmentId={ENV} onBack={onBack} />,
    {
      router: false,
    },
  );

  await expect
    .element(page.getByRole("tab", { name: "Memory" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByText("Remember the deploy checklist")).toBeVisible();

  await userEvent.click(page.getByRole("tab", { name: "Standing instructions" }));
  await expect.element(page.getByText("Always keep changes small.")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Back" }));
  expect(onBack).toHaveBeenCalledTimes(1);
});

it("shows a collapsed pending badge and toggles the mission panel from the header", async () => {
  reset();
  const onToggleMissionPanel = vi.fn();
  await using _screen = await render(
    <BotRouterHeaderTrailing
      missionPanelOpen={false}
      pendingCount={2}
      hasDanger={false}
      onToggleMissionPanel={onToggleMissionPanel}
    />,
    { router: false },
  );

  const toggle = page.getByRole("button", { name: "Toggle mission panel" });
  await expect.element(toggle).toBeVisible();
  expect(toggle.element().textContent).toContain("2");
  await userEvent.click(toggle);
  expect(onToggleMissionPanel).toHaveBeenCalledTimes(1);
});

it("switches between Watching and Memory inside the fallback details popover without closing on header triggers", async () => {
  reset();
  state.shellThreads = [threadShell()];
  await using screen = await render(<FallbackPopoverHarness />);
  const headerToggleTrigger = screen.container.querySelector<HTMLButtonElement>(
    'button[data-bot-details-trigger][aria-label="Toggle mission panel"]',
  )!;

  await userEvent.click(headerToggleTrigger);
  await expect.element(page.getByRole("dialog", { name: "Thread details" })).toBeVisible();
  await expect.element(page.getByText("Running lane work")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "More Bot options" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Memory & instructions" }));
  await expect.element(page.getByText("Remember the deploy checklist")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Back" }));
  await expect.element(page.getByText("Running lane work")).toBeVisible();

  await userEvent.click(headerToggleTrigger);
  await expect
    .element(page.getByRole("dialog", { name: "Thread details" }))
    .not.toBeInTheDocument();
});

it("applies botDetailsItems memory/instructions visibility inside the fallback details popover", async () => {
  reset();
  state.shellThreads = [threadShell()];
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    botDetailsItems: {
      inbox: false,
      supervisedThreads: true,
      memory: false,
      instructions: true,
    },
  });
  await using _screen = await render(<FallbackPopoverHarness />);

  await userEvent.click(page.getByRole("button", { name: "More Bot options" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Memory & instructions" }));
  const dialog = page.getByRole("dialog", { name: "Thread details" });
  await expect.element(dialog).toBeVisible();
  expect(dialog.getByRole("tablist", { name: "Memory and instructions" }).query()).toBeNull();
  await expect.element(dialog.getByText("Always keep changes small.")).toBeVisible();
});

function ReviewGuardHarness({
  items,
  tick,
}: {
  readonly items: ReadonlyArray<BotRouterInboxItem>;
  readonly tick: number;
}) {
  const inbox = useBotInboxActions({
    environmentId: ENV,
    overview: overview(items),
    onRefresh: () => {},
  });
  return (
    <div data-tick={tick}>
      <BotReviewView
        environmentId={ENV}
        environmentLabel="Local"
        botName="Bot"
        celebrating={false}
        environmentSelector={null}
        inbox={inbox}
        selectedItemId={null}
        onSelectItem={() => {}}
        onBack={() => {}}
        onOpenLane={() => {}}
        onRefreshOverview={() => {}}
      />
    </div>
  );
}

it("re-enables BotReviewView actions after the 300ms post-resolution guard even if re-rendered mid-cooldown", async () => {
  reset();
  const prevViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  await using _restoreViewport = {
    [Symbol.asyncDispose]: () => page.viewport(prevViewport.width, prevViewport.height),
  };
  using _timers = fakeTimers();
  const first = approvalItem();
  const second = questionItem();
  await using screen = await render(<ReviewGuardHarness items={[first, second]} tick={0} />);

  await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();

  await screen.rerender(<ReviewGuardHarness items={[second]} tick={1} />);
  const stagingButton = screen.getByRole("button", { name: "Staging" });
  await expect.element(stagingButton).toBeDisabled();

  await act(() => vi.advanceTimersByTime(100));
  await screen.rerender(<ReviewGuardHarness items={[second]} tick={2} />);
  await expect.element(stagingButton).toBeDisabled();

  await act(() => vi.advanceTimersByTime(250));
  await expect.element(stagingButton).toBeEnabled();
});

it("passes machine environmentId when navigating to Bot settings from BotRouterOverflowMenu", async () => {
  reset();
  await using screen = await render(<FallbackPopoverHarness environmentId={ENV} />);
  await userEvent.click(screen.getByRole("button", { name: "More Bot options" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Bot settings" }));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/settings/bot",
    search: { machine: ENV },
  });
});
