import { useAtomValue } from "@effect/atom-react";
import {
  buildBotMissionFleet,
  countOpenCircuits,
  countWatchdogAttention,
  watchdogTone,
  withBotTarget,
  type BotMissionFleetModel,
  type BotMissionFleetRow,
  type BotMissionFleetRowStatus,
  type WatchdogTone,
} from "@t3tools/client-runtime/bot";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  workItemBlockedByVerification,
  workItemVerificationActive,
} from "@t3tools/client-runtime/work-item";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type BotSupervisionLaneSummary,
  CommandId,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  type ThreadPullRequestLink,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, CheckIcon, ChevronDownIcon, PlusIcon } from "lucide-react";
import { createContext, use, useState, type ReactNode } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useNowMinute } from "../../hooks/useNowMinute";
import { filterNonBotProjects } from "../../lib/bot";
import {
  buildBotWorkItemPrompt,
  mergeBotHandoffPrompt,
  queueBotHandoff,
} from "../../lib/botHandoff";
import { updateBotSupervision } from "../../lib/botSupervisionUpdates";
import { cn, randomUUID } from "../../lib/utils";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { contractLinePreview, parseLaneContract } from "./botSuperAgent.logic";
import type { BotInboxActions } from "./useBotInboxActions";

export interface BotWatchingRuntime {
  readonly botName: string;
  readonly onRetryOverview: () => void;
  readonly inbox: BotInboxActions;
  readonly lanes: ReadonlyArray<BotSupervisionLaneSummary>;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}

const EMPTY_WORK_ITEMS: readonly WorkItemSummary[] = [];
const EMPTY_FLEET: BotMissionFleetModel = {
  activeRows: [],
  pausedRows: [],
  unlinkedDeliveries: [],
  todos: [],
  summary: { total: 0, running: 0, attention: 0, danger: 0, muted: 0 },
};

const FLEET_STATUS_DOT: Readonly<Record<BotMissionFleetRowStatus, string>> = {
  danger: "bg-destructive",
  attention: "bg-warning",
  running: "bg-success",
  ready: "bg-muted-foreground/50",
  muted: "bg-muted-foreground/30",
};

const WATCHDOG_TONE_DOT: Readonly<Record<WatchdogTone, string>> = {
  healthy: "bg-success",
  muted: "bg-muted-foreground/30",
  attention: "bg-warning-foreground",
  danger: "bg-destructive",
};

function pullRequestChipLabel(pr: ThreadPullRequestLink, resolve: ReturnType<typeof useMessages>) {
  const snapshot = pr.snapshot;
  if (snapshot === null) return resolve(msg`PR #${{ number: pr.number }}`);
  if (snapshot.state === "merged") return resolve(msg`PR #${{ number: pr.number }} · Merged`);
  if (snapshot.state === "closed") return resolve(msg`PR #${{ number: pr.number }} · Closed`);
  return snapshot.isDraft
    ? resolve(msg`PR #${{ number: pr.number }} · Draft`)
    : resolve(msg`PR #${{ number: pr.number }} · Open`);
}

function deliveryChipLabel(item: WorkItemSummary, resolve: ReturnType<typeof useMessages>) {
  const issue = item.issue;
  if (issue === undefined) return null;
  const tracker =
    issue.provider === "meituan" ? "ONES" : issue.provider === "github" ? "GitHub" : null;
  if (tracker === null) return null;
  const summary = item.deliverySummary;
  return summary === undefined
    ? resolve(msg`${{ tracker }} #${{ issueId: issue.id }}`)
    : resolve(
        msg`${{ tracker }} #${{ issueId: issue.id }} · PR ${{ merged: summary.mergedPullRequests }}/${{ required: summary.requiredPullRequests }}`,
      );
}

function WatchingLaneGoal({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const laneQuery = useEnvironmentQuery(
    serverEnvironment.botLaneRead({ environmentId, input: { threadId } }),
  );
  const contract = parseLaneContract(laneQuery.data?.content ?? null);
  const goal = contractLinePreview(contract.goal);
  if (goal === null) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-2xs font-medium text-muted-foreground">{gt`Supervision goal`}</span>
      <p data-privacy="message" className="text-xs leading-relaxed break-words text-foreground/90">
        {goal}
      </p>
    </div>
  );
}

interface BotWatchingContextValue {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly inbox: BotInboxActions;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
  readonly onOpenWatchdog: () => void;
  readonly fleet: BotMissionFleetModel;
  readonly workItemsSupported: boolean;
  readonly healthTone: WatchdogTone;
  readonly healthLabel: string;
  readonly busyKey: string | null;
  readonly canActWatchdog: boolean;
  readonly canManageSupervision: boolean;
  readonly canMutateWorkItem: boolean;
  readonly todoProjects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
  readonly effectiveTodoProject: { readonly id: ProjectId; readonly title: string } | null;
  readonly setSelectedTodoProjectId: (projectId: ProjectId) => void;
  readonly runRowWatchdogAction: (
    row: BotMissionFleetRow,
    action: "reset_circuit" | "mute" | "unmute",
  ) => Promise<void>;
  readonly setSupervision: (
    threadId: ThreadId,
    action: "pause" | "resume",
    key: string,
  ) => Promise<void>;
  readonly createTodo: (title: string) => Promise<boolean>;
  readonly archiveTodo: (item: WorkItemSummary) => Promise<void>;
  readonly handOffTodoToBot: (item: WorkItemSummary) => void;
  readonly openWorkItem: (item: WorkItemSummary) => void;
}

const BotWatchingContext = createContext<BotWatchingContextValue | null>(null);

export interface BotWatchingProviderProps extends BotWatchingRuntime {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | null | undefined;
  readonly onOpenWatchdog: () => void;
  readonly onHandoffStarted?: (() => void) | undefined;
  readonly loadWatchdog?: boolean | undefined;
  readonly loadWorkItems?: boolean | undefined;
  readonly children: ReactNode;
}

export function BotWatchingProvider({
  environmentId,
  threadId = null,
  botName,
  inbox,
  lanes,
  onOpenLane,
  onOpenWatchdog,
  onRetryOverview,
  onHandoffStarted,
  loadWatchdog = true,
  loadWorkItems = true,
  children,
}: BotWatchingProviderProps) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();

  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const [selectedTodoProjectId, setSelectedTodoProjectId] = useState<ProjectId | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const serverConfigs = useServerConfigs();
  const serverConfig = serverConfigs.get(environmentId);
  const settings = serverConfig?.settings;
  const threads = useQuietThreadShells();
  const projects = useProjects();

  const watchdogQuery = useEnvironmentQuery(
    loadWatchdog ? serverEnvironment.botWatchdogSnapshot({ environmentId, input: {} }) : null,
  );
  const workItemsSupported = serverConfig?.workItems === true;
  const workItemsQuery = useEnvironmentQuery(
    loadWorkItems && workItemsSupported
      ? serverEnvironment.workItemsLive({ environmentId, input: { limit: 100 } })
      : null,
  );

  const canActWatchdog = useAtomValue(
    serverEnvironment.botWatchdogAction.permissionAtom(environmentId),
  );
  const canManageSupervision = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const canMutateWorkItem = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId),
  );
  const runWatchdogAction = useAtomCommand(serverEnvironment.botWatchdogAction, {
    reportFailure: false,
  });
  const mutateWorkItem = useAtomCommand(serverEnvironment.mutateWorkItem, {
    reportFailure: false,
  });

  const fleet =
    settings === undefined
      ? EMPTY_FLEET
      : buildBotMissionFleet({
          environmentId,
          settings,
          threads,
          projects,
          lanes,
          watchdogTargets: watchdogQuery.data?.targets ?? [],
          workItems: workItemsQuery.data?.items ?? EMPTY_WORK_ITEMS,
          nowMs,
        });

  const todoProjects = filterNonBotProjects(projects, threads, serverConfigs).filter(
    (project) =>
      project.environmentId === environmentId && !project.isScratch && project.archivedAt === null,
  );
  const effectiveTodoProject =
    todoProjects.find((project) => project.id === selectedTodoProjectId) ?? todoProjects[0] ?? null;

  const allWatchdogTargets = withBotTarget(
    watchdogQuery.data?.botTarget,
    watchdogQuery.data?.targets ?? [],
  );
  const attentionCount = countWatchdogAttention(allWatchdogTargets);
  const openCircuits = countOpenCircuits(allWatchdogTargets);
  const hasDanger =
    openCircuits > 0 ||
    allWatchdogTargets.some((target) => watchdogTone(target.healthStatus) === "danger");
  const healthTone: WatchdogTone = hasDanger
    ? "danger"
    : attentionCount > 0
      ? "attention"
      : "healthy";
  const healthLabel =
    openCircuits > 0
      ? gt`Auto-retry paused`
      : attentionCount > 0
        ? gt`${{ count: attentionCount }} attention`
        : gt`Healthy`;

  const refreshAll = () => {
    watchdogQuery.refresh();
    workItemsQuery.refresh();
    onRetryOverview();
  };

  const runRowWatchdogAction = async (
    row: BotMissionFleetRow,
    action: "reset_circuit" | "mute" | "unmute",
  ) => {
    if (!canActWatchdog || busyKey !== null) return;
    setBusyKey(`${row.threadId}:${action}`);
    const result = await runWatchdogAction({
      environmentId,
      input: {
        threadId: row.threadId,
        action,
        ...(action === "mute" ? { durationMinutes: 60 } : {}),
      },
    });
    setBusyKey(null);
    if (result._tag === "Success") {
      refreshAll();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update supervision`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const setSupervision = async (threadId: ThreadId, action: "pause" | "resume", key: string) => {
    if (!canManageSupervision || busyKey !== null) return;
    setBusyKey(key);
    const result = await updateBotSupervision(environmentId, threadId, action);
    setBusyKey(null);
    if (result === null) return;
    if (result._tag === "Success") {
      refreshAll();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update ${{ name: botName }} supervision`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const createTodo = async (rawTitle: string): Promise<boolean> => {
    const title = rawTitle.trim();
    if (!title || effectiveTodoProject === null || !canMutateWorkItem || busyKey !== null) {
      return false;
    }
    setBusyKey("create-todo");
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "create",
        commandId: CommandId.make(randomUUID()),
        projectId: effectiveTodoProject.id,
        title: title.slice(0, 300),
        description: "",
        constraints: [],
        acceptanceCriteria: [],
        priority: "P2",
        sources: [],
      },
    });
    setBusyKey(null);
    if (result._tag === "Success") {
      workItemsQuery.refresh();
      return true;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not add the todo`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
    return false;
  };

  const archiveTodo = async (item: WorkItemSummary) => {
    if (!canMutateWorkItem || busyKey !== null) return;
    setBusyKey(`${item.id}:archive`);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "archive",
        commandId: CommandId.make(randomUUID()),
        id: item.id,
        expectedVersion: item.version,
        archived: true,
      },
    });
    setBusyKey(null);
    if (result._tag === "Success") {
      workItemsQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not archive the todo`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const handOffTodoToBot = (item: WorkItemSummary) => {
    const projectTitle =
      projects.find(
        (project) => project.environmentId === environmentId && project.id === item.projectId,
      )?.title ?? undefined;
    const prompt = buildBotWorkItemPrompt(
      {
        title: item.title,
        workItemId: item.id,
        projectTitle,
        intent: "implement",
      },
      m,
    );
    if (threadId !== null) {
      const store = useComposerDraftStore.getState();
      const target = scopeThreadRef(environmentId, threadId);
      store.setPrompt(
        target,
        mergeBotHandoffPrompt(store.getComposerDraft(target)?.prompt, prompt),
      );
    } else {
      queueBotHandoff(environmentId, prompt);
    }
    onHandoffStarted?.();
  };

  const openWorkItem = (item: WorkItemSummary) => {
    void navigate({
      to: "/bot",
      search: {
        env: environmentId,
        view: "ledger",
        workItemId: item.id,
        environmentId,
        ...(item.issue
          ? {
              provider: item.issue.provider,
              issueProvider: item.issue.provider,
              issueId: item.issue.id,
              issueUrl: item.issue.url,
              issueProjectId: item.projectId,
              issueScope: item.issue.repository,
            }
          : {}),
      },
    });
  };

  return (
    <BotWatchingContext
      value={{
        environmentId,
        botName,
        inbox,
        onOpenLane,
        onOpenWatchdog,
        fleet,
        workItemsSupported,
        healthTone,
        healthLabel,
        busyKey,
        canActWatchdog,
        canManageSupervision,
        canMutateWorkItem,
        todoProjects,
        effectiveTodoProject,
        setSelectedTodoProjectId,
        runRowWatchdogAction,
        setSupervision,
        createTodo,
        archiveTodo,
        handOffTodoToBot,
        openWorkItem,
      }}
    >
      {children}
    </BotWatchingContext>
  );
}

export function BotSupervisedThreadsBlock() {
  const gt = useGT();
  const m = useMessages();
  const ctx = use(BotWatchingContext);
  const [expandedRowId, setExpandedRowId] = useState<ThreadId | null>(null);
  const [pausedOpen, setPausedOpen] = useState(false);

  if (ctx === null) return null;
  const {
    environmentId,
    inbox,
    onOpenLane,
    onOpenWatchdog,
    fleet,
    healthTone,
    healthLabel,
    busyKey,
    canActWatchdog,
    canManageSupervision,
    runRowWatchdogAction,
    setSupervision,
  } = ctx;

  const title =
    fleet.activeRows.length > 0
      ? gt`Supervised threads · ${{ count: fleet.activeRows.length }}`
      : gt({ context: "bot details item: threads supervised by Bot" })`Supervised threads`;

  return (
    <ThreadDetailsSection
      headingId="bot-details-supervised-heading"
      title={title}
      data-bot-watching-panel
      actions={
        <ThreadDetailsControl part="meta" onClick={onOpenWatchdog} className="shrink-0">
          <span
            aria-hidden
            className={cn("size-1.5 shrink-0 rounded-full", WATCHDOG_TONE_DOT[healthTone])}
          />
          <span>{healthLabel}</span>
        </ThreadDetailsControl>
      }
    >
      <div className="flex flex-col gap-1">
        {fleet.activeRows.length === 0 ? (
          <p className="px-2.5 py-2 text-xs text-muted-foreground">
            {gt`No active supervised threads.`}
          </p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {fleet.activeRows.map((row) => {
              const expanded = expandedRowId === row.threadId;
              const firstPr = row.pullRequests[0] ?? null;
              const prLabel = firstPr === null ? null : pullRequestChipLabel(firstPr, m);
              const deliveryLabel =
                row.delivery === null ? null : deliveryChipLabel(row.delivery, m);
              const lane = row.lane;

              return (
                <li
                  key={row.threadId}
                  data-bot-watching-row-id={row.threadId}
                  className={cn(
                    "flex min-w-0 flex-col gap-1 rounded-lg px-2 py-1.5 transition-colors",
                    expanded ? "bg-muted/50" : "hover:bg-muted/40",
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden
                      className={cn("size-1.5 shrink-0 rounded-full", FLEET_STATUS_DOT[row.status])}
                    />
                    <button
                      type="button"
                      data-privacy="title"
                      onClick={() => inbox.openThread(row.threadId)}
                      className="min-w-0 flex-1 cursor-pointer truncate text-left text-xs font-medium text-foreground outline-none transition-colors hover:text-foreground/75 focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      {row.title}
                    </button>
                    <ThreadDetailsControl
                      part="icon"
                      aria-label={expanded ? gt`Hide details` : gt`Show details`}
                      aria-expanded={expanded}
                      onClick={() => setExpandedRowId(expanded ? null : row.threadId)}
                    >
                      <ChevronDownIcon
                        aria-hidden
                        strokeWidth={1.5}
                        className={cn(
                          "size-3.5 shrink-0 transition-transform",
                          !expanded && "-rotate-90",
                        )}
                      />
                    </ThreadDetailsControl>
                  </div>

                  <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 ps-3.5 text-2xs text-muted-foreground">
                    {row.projectTitle !== null ? (
                      <span data-privacy="project" className="max-w-32 truncate">
                        {row.projectIsScratch === true ? gt`No project` : row.projectTitle}
                      </span>
                    ) : null}
                    {prLabel !== null ? (
                      <Badge variant="secondary" size="sm" data-privacy="title">
                        {prLabel}
                      </Badge>
                    ) : null}
                    {deliveryLabel !== null ? (
                      <Badge variant="secondary" size="sm" data-privacy="title">
                        {deliveryLabel}
                      </Badge>
                    ) : null}
                    {row.circuitOpen ? (
                      <Badge variant="destructive" size="sm">
                        {gt`Auto-retry paused`}
                      </Badge>
                    ) : null}
                    {row.muted ? (
                      <Badge variant="secondary" size="sm">
                        {gt`Muted`}
                      </Badge>
                    ) : null}
                  </div>

                  {expanded ? (
                    <div className="mt-1 flex flex-col gap-2 border-t border-border/60 pt-2 ps-3.5">
                      {row.faultSummary !== null ? (
                        <div className="flex flex-col gap-0.5">
                          <span className="text-2xs font-medium text-destructive-foreground">
                            {gt`Fault diagnosis`}
                          </span>
                          <p
                            data-privacy="message"
                            className="text-xs leading-relaxed break-words text-destructive-foreground"
                          >
                            {row.faultSummary}
                          </p>
                        </div>
                      ) : null}
                      {row.laneExists ? (
                        <WatchingLaneGoal environmentId={environmentId} threadId={row.threadId} />
                      ) : null}
                      {row.lastEventSummary !== null ? (
                        <div className="flex flex-col gap-0.5">
                          <span className="text-2xs font-medium text-muted-foreground">
                            {gt`Latest update`}
                          </span>
                          <p
                            data-privacy="message"
                            className="text-xs leading-relaxed break-words text-foreground/90"
                          >
                            {row.lastEventSummary}
                          </p>
                        </div>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-1.5">
                        {row.circuitOpen ? (
                          <>
                            <Button
                              size="xs"
                              variant="default"
                              disabled={busyKey !== null || !canActWatchdog}
                              onClick={() => void runRowWatchdogAction(row, "reset_circuit")}
                            >
                              {busyKey === `${row.threadId}:reset_circuit` ? (
                                <Spinner size="xs" />
                              ) : null}
                              {gt`Resume & retry`}
                            </Button>
                            {row.muted ? (
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={busyKey !== null || !canActWatchdog}
                                onClick={() => void runRowWatchdogAction(row, "unmute")}
                              >
                                {gt`Unmute`}
                              </Button>
                            ) : (
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={busyKey !== null || !canActWatchdog}
                                onClick={() => void runRowWatchdogAction(row, "mute")}
                              >
                                {gt`Mute 1h`}
                              </Button>
                            )}
                          </>
                        ) : (
                          <>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busyKey !== null || !canManageSupervision}
                              onClick={() =>
                                void setSupervision(row.threadId, "pause", `${row.threadId}:pause`)
                              }
                            >
                              {busyKey === `${row.threadId}:pause` ? <Spinner size="xs" /> : null}
                              {gt`Pause supervision`}
                            </Button>
                            {row.muted ? (
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={busyKey !== null || !canActWatchdog}
                                onClick={() => void runRowWatchdogAction(row, "unmute")}
                              >
                                {gt`Unmute`}
                              </Button>
                            ) : null}
                            {row.laneExists && lane !== null ? (
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() => onOpenLane(lane.laneThreadId)}
                              >
                                {gt`Supervision`}
                              </Button>
                            ) : null}
                          </>
                        )}
                        <span className="ml-auto flex shrink-0">
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => inbox.openThread(row.threadId)}
                          >
                            {gt`Open`}
                            <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                          </Button>
                        </span>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}

        {fleet.pausedRows.length > 0 ? (
          <div className="flex flex-col gap-1 pt-1">
            <ThreadDetailsControl
              part="row"
              tone="muted"
              aria-expanded={pausedOpen}
              onClick={() => setPausedOpen((value) => !value)}
            >
              <ChevronDownIcon
                aria-hidden
                strokeWidth={1.5}
                className={cn(
                  "size-3.5 shrink-0 transition-transform",
                  !pausedOpen && "-rotate-90",
                )}
              />
              <span className="truncate text-2xs">
                {gt`Paused (${{ count: fleet.pausedRows.length }})`}
              </span>
            </ThreadDetailsControl>
            {pausedOpen ? (
              <ul className="flex flex-col gap-0.5">
                {fleet.pausedRows.map((row) => (
                  <li
                    key={row.id}
                    className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-muted/60"
                  >
                    <div className="flex min-w-0 flex-1 flex-col">
                      <button
                        type="button"
                        data-privacy="title"
                        onClick={() => inbox.openThread(row.id)}
                        className="min-w-0 cursor-pointer truncate text-left text-xs font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        {row.title}
                      </button>
                      {row.projectTitle !== null ? (
                        <span
                          data-privacy="project"
                          className="truncate text-2xs text-muted-foreground"
                        >
                          {row.projectIsScratch === true ? gt`No project` : row.projectTitle}
                        </span>
                      ) : null}
                    </div>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busyKey !== null || !canManageSupervision}
                      onClick={() => void setSupervision(row.id, "resume", `${row.id}:resume`)}
                    >
                      {busyKey === `${row.id}:resume` ? <Spinner size="xs" /> : null}
                      {gt`Resume`}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

export function BotTodosDeliveriesBlock() {
  const gt = useGT();
  const m = useMessages();
  const ctx = use(BotWatchingContext);
  const [todoFormOpen, setTodoFormOpen] = useState(false);
  const [todoTitle, setTodoTitle] = useState("");

  if (ctx === null) return null;
  const {
    botName,
    fleet,
    workItemsSupported,
    busyKey,
    canMutateWorkItem,
    todoProjects,
    effectiveTodoProject,
    setSelectedTodoProjectId,
    createTodo,
    archiveTodo,
    handOffTodoToBot,
    openWorkItem,
  } = ctx;

  if (!workItemsSupported && fleet.unlinkedDeliveries.length === 0) {
    return null;
  }

  const totalCount = fleet.todos.length + fleet.unlinkedDeliveries.length;
  const title =
    totalCount > 0
      ? gt`Todos & deliveries · ${{ count: totalCount }}`
      : gt({ context: "bot details item: todos and active deliveries" })`Todos & deliveries`;

  const submitTodo = async () => {
    const ok = await createTodo(todoTitle);
    if (ok) {
      setTodoTitle("");
      setTodoFormOpen(false);
    }
  };

  return (
    <ThreadDetailsSection
      headingId="bot-details-todos-heading"
      title={title}
      data-bot-todos-panel
      actions={
        workItemsSupported && canMutateWorkItem && effectiveTodoProject !== null ? (
          <ThreadDetailsControl
            part="meta"
            aria-expanded={todoFormOpen}
            onClick={() => setTodoFormOpen((value) => !value)}
          >
            <PlusIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
            <span>{gt({ context: "bot watching panel todo list" })`To do`}</span>
          </ThreadDetailsControl>
        ) : null
      }
    >
      <div className="flex flex-col gap-1.5">
        {workItemsSupported && todoFormOpen ? (
          <div className="mx-1 flex flex-col gap-2 rounded-lg bg-muted/45 p-2">
            <Input
              size="sm"
              value={todoTitle}
              disabled={busyKey !== null}
              maxLength={300}
              placeholder={gt`What should ${{ name: botName }} track?`}
              aria-label={gt`New todo`}
              onChange={(event) => setTodoTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                void submitTodo();
              }}
            />
            <div className="flex items-center justify-between gap-2">
              {todoProjects.length > 1 && effectiveTodoProject !== null ? (
                <Select
                  value={effectiveTodoProject.id}
                  onValueChange={(nextValue) => {
                    if (nextValue !== null) {
                      setSelectedTodoProjectId(nextValue as ProjectId);
                    }
                  }}
                >
                  <SelectTrigger size="xs" aria-label={gt`Target project`}>
                    <SelectValue>
                      <span data-privacy="project" className="truncate">
                        {effectiveTodoProject.title}
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="start">
                    {todoProjects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        <span data-privacy="project">{project.title}</span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : effectiveTodoProject !== null ? (
                <span
                  data-privacy="project"
                  className="min-w-0 truncate text-2xs text-muted-foreground"
                >
                  {effectiveTodoProject.title}
                </span>
              ) : null}
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={busyKey !== null}
                  onClick={() => {
                    setTodoFormOpen(false);
                    setTodoTitle("");
                  }}
                >
                  {gt`Cancel`}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  disabled={busyKey !== null || todoTitle.trim() === ""}
                  onClick={() => void submitTodo()}
                >
                  {busyKey === "create-todo" ? <Spinner size="xs" /> : null}
                  {gt`Add`}
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {workItemsSupported ? (
          fleet.todos.length === 0 ? (
            <p className="px-2.5 py-1 text-xs text-muted-foreground">{gt`No open todos.`}</p>
          ) : (
            <div className="flex flex-col gap-0.5">
              {fleet.todos.map((todo) => (
                <div
                  key={todo.id}
                  className="group/todo flex min-h-8 min-w-0 items-center gap-2 rounded-lg px-2 transition-colors hover:bg-muted/60"
                >
                  <span
                    aria-hidden
                    className="size-1.5 shrink-0 rounded-full bg-muted-foreground/50"
                  />
                  <button
                    type="button"
                    data-privacy="title"
                    onClick={() => openWorkItem(todo)}
                    className="min-w-0 flex-1 cursor-pointer truncate text-left text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    {todo.title}
                  </button>
                  <div className="flex shrink-0 items-center gap-1 transition-opacity sm:opacity-0 sm:group-hover/todo:opacity-100 sm:group-focus-within/todo:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100">
                    <ThreadDetailsControl
                      part="meta"
                      disabled={workItemBlockedByVerification(todo)}
                      onClick={() => handOffTodoToBot(todo)}
                    >
                      {gt`Hand off`}
                    </ThreadDetailsControl>
                    <ThreadDetailsControl
                      part="icon"
                      aria-label={gt`Archive`}
                      disabled={
                        !canMutateWorkItem || busyKey !== null || workItemVerificationActive(todo)
                      }
                      onClick={() => void archiveTodo(todo)}
                    >
                      {busyKey === `${todo.id}:archive` ? (
                        <Spinner size="xs" />
                      ) : (
                        <CheckIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                      )}
                    </ThreadDetailsControl>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : null}

        {fleet.unlinkedDeliveries.length > 0 ? (
          <div className="flex flex-col gap-0.5 pt-1">
            <h4 className="px-2.5 py-0.5 text-2xs font-medium text-muted-foreground">
              {gt`Other deliveries`}
            </h4>
            {fleet.unlinkedDeliveries.map((item) => {
              const deliveryLabel = deliveryChipLabel(item, m);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => openWorkItem(item)}
                  className="flex min-w-0 cursor-pointer flex-col items-start gap-1 rounded-lg px-2 py-1.5 text-left outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span
                    data-privacy="title"
                    className="w-full min-w-0 truncate text-xs font-medium text-foreground"
                  >
                    {item.title}
                  </span>
                  {deliveryLabel !== null ? (
                    <Badge variant="secondary" size="sm" data-privacy="title">
                      {deliveryLabel}
                    </Badge>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
