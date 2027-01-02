import { useAtomValue } from "@effect/atom-react";
import { resolveBotEnvironmentSwitcherStatus } from "@t3tools/client-runtime/bot";
import {
  formatBotBriefPlainText,
  isBotLatestMessageRecent,
  resolveBotUpdateTakeaway,
  type ScopedBotRouterUpdateGroup,
} from "@t3tools/client-runtime/bot-inbox";
import { partitionBotLedgerItems } from "@t3tools/client-runtime/bot-ledger";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  BotRouterInboxRecentMessage,
  EnvironmentId,
  ThreadId,
  ThreadPullRequestLink,
  WorkItemSummary,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, part, plural, useGT, useLocale, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CornerDownLeftIcon,
  GitBranchIcon,
  MessageSquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { DEFAULT_BOT_NAME_MSG } from "../../lib/bot";
import { buildBotWorkItemPrompt, queueBotHandoff } from "../../lib/botHandoff";
import { cn } from "../../lib/utils";
import { isSensitiveBranchName } from "../../privacy/privacyMode";
import { useDelegatedUnderParent, useProjects, useQuietThreadShells } from "../../state/entities";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import {
  BOT_ACTIVE_ROW_DOT_CLASS,
  BotEnvironmentTag,
  collectExistingBotLaneKeys,
  deriveBotSupervisedThreadRows,
  formatBotSupervisedThreadStatusLabel,
  indexDecisionStreamEntries,
  resolveBotInboxItemMetadata,
  workItemsByEnvironmentIdsAtom,
  type BotSupervisedThreadRow,
} from "./botBriefShared";
import { BotDecisionItem, BotSettledReceiptRow } from "./BotDecisionItem";
import { BotEnvironmentSwitcher, type BotEnvironmentSwitcherItem } from "./BotEnvironmentSwitcher";
import { BotHandoffImageStrip, useBotHandoffImages } from "./BotHandoffImages";
import { useBotAmbientState } from "./botAmbientStore";
import { BotMemoryInstructionsPanel } from "./BotMemoryInstructionsPanel";
import { BotPetIcon } from "./BotPetIcon";
import { BotRouterOverflowMenu, BotViewModeToggle } from "./BotRouterHeader";
import { applyBotBriefHandoffSelection, formatBotBriefMastheadLead } from "./botSuperAgent.logic";
import { BOT_TOPBAR_ROW_CLASS } from "./botTopbar";
import {
  useAllEnvironmentsBotData,
  type BotEnvironmentOverviewEntry,
} from "./useAllEnvironmentsBotData";
import {
  buildDecisionStreamEntries,
  useMultiEnvBotInboxActions,
  type MultiEnvBotInboxActions,
} from "./useMultiEnvBotInboxActions";

const MAX_VISIBLE_UPDATES = 4;
const MAX_VISIBLE_DELIVERIES = 6;
const MAX_VISIBLE_TODOS = 6;

interface ScopedWorkItemEntry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly item: WorkItemSummary;
}

function formatPullRequestPill(
  pr: ThreadPullRequestLink,
  resolve: ReturnType<typeof useMessages>,
): string {
  const snapshot = pr.snapshot;
  if (snapshot === null) return resolve(msg`PR #${{ number: pr.number }}`);
  if (snapshot.state === "merged") return resolve(msg`PR #${{ number: pr.number }} · Merged`);
  if (snapshot.state === "closed") return resolve(msg`PR #${{ number: pr.number }} · Closed`);
  return snapshot.isDraft
    ? resolve(msg`PR #${{ number: pr.number }} · Draft`)
    : resolve(msg`PR #${{ number: pr.number }} · Open`);
}

function formatEditorialDate(nowMs: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      weekday: "long",
      month: "long",
      day: "numeric",
    }).format(new Date(nowMs));
  } catch {
    return new Date(nowMs).toDateString();
  }
}

function BriefLatestMessageCard({
  botName,
  message,
  onOpenChat,
}: {
  readonly botName: string;
  readonly message: BotRouterInboxRecentMessage;
  readonly onOpenChat: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formattedText = formatBotBriefPlainText(message.text);
  if (formattedText === "") return null;
  const timeLabel = message.createdAt
    ? formatRelativeTimeLabel(message.createdAt, undefined, m)
    : "";

  return (
    <div
      data-bot-brief-latest-message=""
      className="flex flex-col gap-2 border-l-2 border-border ps-4 py-0.5"
    >
      <div className="flex items-center justify-between gap-3">
        <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-muted-foreground">
          <span className="truncate">{gt`Latest from ${{ name: botName }}`}</span>
          {timeLabel !== "" ? (
            <span className="shrink-0 text-2xs tabular-nums text-muted-foreground/75">
              {timeLabel}
            </span>
          ) : null}
        </span>
        <Button size="xs" variant="ghost" onClick={onOpenChat}>
          {gt`Continue chat`}
          <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
        </Button>
      </div>
      <p
        data-privacy="message"
        className="line-clamp-5 text-sm leading-relaxed whitespace-pre-line text-foreground/90"
      >
        {formattedText}
      </p>
    </div>
  );
}

function BriefUpdatesList({
  updates,
  actions,
  expanded,
  onToggleExpanded,
}: {
  readonly updates: readonly ScopedBotRouterUpdateGroup[];
  readonly actions: MultiEnvBotInboxActions;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expandedDetailKeys, setExpandedDetailKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  if (updates.length === 0) return null;

  const visibleUpdates = expanded ? updates : updates.slice(0, MAX_VISIBLE_UPDATES);
  const hiddenCount = Math.max(0, updates.length - visibleUpdates.length);
  const toggleDetail = (key: string) => {
    setExpandedDetailKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <div className="flex flex-col gap-1">
      <ul className="m-0 flex list-none flex-col divide-y divide-border/45 p-0">
        {visibleUpdates.map((scopedGroup) => {
          const busy = actions.busyGroupKeys.has(scopedGroup.key);
          const canDismiss = actions.permissionsFor(scopedGroup.environmentId).canDismiss;
          const takeaway = resolveBotUpdateTakeaway(scopedGroup.group, m);
          const first = scopedGroup.group.items[0];
          const formattedDetail =
            first?.kind === "briefing" && first.detail ? formatBotBriefPlainText(first.detail) : "";
          const hasExtraDetail = formattedDetail !== "" && formattedDetail !== takeaway;
          const detailExpanded = expandedDetailKeys.has(scopedGroup.key);
          const timeLabel = formatRelativeTimeLabel(
            scopedGroup.group.latestCreatedAt,
            undefined,
            m,
          );
          return (
            <li key={scopedGroup.key} className="flex items-start justify-between gap-3 py-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <button
                  type="button"
                  disabled={scopedGroup.group.targetThreadId === null}
                  onClick={() => {
                    if (scopedGroup.group.targetThreadId !== null) {
                      actions.openThread(
                        scopedGroup.environmentId,
                        scopedGroup.group.targetThreadId,
                      );
                    }
                  }}
                  className="flex min-w-0 w-full cursor-pointer flex-col gap-1 text-left outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default"
                >
                  <span className="flex items-center gap-2">
                    <span
                      data-privacy="title"
                      className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                    >
                      {scopedGroup.group.targetTitle}
                    </span>
                    {timeLabel !== "" ? (
                      <span className="shrink-0 text-2xs tabular-nums text-muted-foreground/75">
                        {timeLabel}
                      </span>
                    ) : null}
                  </span>
                  {takeaway !== "" ? (
                    <span
                      data-privacy="message"
                      className="line-clamp-3 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground"
                    >
                      {takeaway}
                    </span>
                  ) : null}
                </button>
                {hasExtraDetail ? (
                  <div className="flex flex-col gap-1">
                    <button
                      type="button"
                      aria-expanded={detailExpanded}
                      onClick={() => toggleDetail(scopedGroup.key)}
                      className="flex w-fit cursor-pointer items-center gap-1 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                    >
                      <ChevronDownIcon
                        aria-hidden
                        strokeWidth={1.5}
                        className={cn(
                          "size-3 transition-transform",
                          !detailExpanded && "-rotate-90",
                        )}
                      />
                      <span>{detailExpanded ? gt`Hide details` : gt`Details`}</span>
                    </button>
                    {detailExpanded ? (
                      <p
                        data-privacy="message"
                        className="m-0 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground/90"
                      >
                        {formattedDetail}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </div>
              {canDismiss ? (
                <Button
                  size="icon-xs"
                  variant="ghost"
                  disabled={busy}
                  aria-label={gt`Dismiss update`}
                  onClick={() => void actions.dismissGroup(scopedGroup)}
                >
                  {busy ? (
                    <Spinner size="xs" />
                  ) : (
                    <XIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
                  )}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {hiddenCount > 0 || (expanded && updates.length > MAX_VISIBLE_UPDATES) ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggleExpanded}
          className="mt-1 flex w-fit cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <ChevronDownIcon
            aria-hidden
            strokeWidth={1.5}
            className={cn("size-3.5 transition-transform", !expanded && "-rotate-90")}
          />
          <span>
            {expanded ? gt`Show fewer updates` : gt`Show ${{ count: hiddenCount }} more updates`}
          </span>
        </button>
      ) : null}
    </div>
  );
}

function BriefProgressContent({
  activeThreadRows,
  deliveries,
  todos,
  onOpenThread,
  onOpenLane,
  onOpenDelivery,
  onHandOffTodo,
}: {
  readonly activeThreadRows: readonly BotSupervisedThreadRow[];
  readonly deliveries: readonly ScopedWorkItemEntry[];
  readonly todos: readonly ScopedWorkItemEntry[];
  readonly onOpenThread: (row: BotSupervisedThreadRow) => void;
  readonly onOpenLane: (environmentId: EnvironmentId, laneThreadId: ThreadId) => void;
  readonly onOpenDelivery: (entry: ScopedWorkItemEntry) => void;
  readonly onHandOffTodo: (environmentId: EnvironmentId, todo: WorkItemSummary) => void;
}) {
  const gt = useGT();
  const m = useMessages();

  return (
    <div className="flex flex-col gap-5">
      {activeThreadRows.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
            {gt`Supervised threads`}
          </h3>
          <ul className="m-0 flex list-none flex-col divide-y divide-border/45 p-0">
            {activeThreadRows.map((row) => {
              const statusLabel = formatBotSupervisedThreadStatusLabel(row.status, gt);
              const timeLabel = formatRelativeTimeLabel(row.updatedAt, undefined, m);
              return (
                <li key={row.key} className="flex items-center gap-3 py-3">
                  <button
                    type="button"
                    onClick={() => onOpenThread(row)}
                    className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 text-left outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <div className="flex items-center gap-2">
                      <span
                        aria-hidden
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          BOT_ACTIVE_ROW_DOT_CLASS[row.status],
                        )}
                      />
                      <span
                        data-privacy="title"
                        className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                      >
                        {row.title}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">{statusLabel}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 ps-3.5 text-xs text-muted-foreground">
                      {row.projectTitle !== null ? (
                        <span data-privacy="project" className="truncate">
                          {row.projectTitle}
                        </span>
                      ) : null}
                      {row.branch !== null ? (
                        <span className="inline-flex items-center gap-1 font-mono text-2xs">
                          <GitBranchIcon
                            aria-hidden
                            strokeWidth={1.5}
                            className="size-3 shrink-0"
                          />
                          <span
                            data-privacy={isSensitiveBranchName(row.branch) ? "title" : undefined}
                            className="max-w-44 truncate"
                          >
                            {row.branch}
                          </span>
                        </span>
                      ) : null}
                      {row.pullRequests.slice(0, 2).map((pr) => (
                        <Badge
                          key={pr.url}
                          variant={pr.snapshot?.state === "merged" ? "success" : "secondary"}
                          size="sm"
                          data-privacy="title"
                        >
                          {formatPullRequestPill(pr, m)}
                        </Badge>
                      ))}
                      {timeLabel !== "" ? (
                        <span className="ml-auto shrink-0 text-2xs tabular-nums">{timeLabel}</span>
                      ) : null}
                    </div>
                  </button>
                  {row.laneExists && row.laneThreadId !== null ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => onOpenLane(row.environmentId, row.laneThreadId!)}
                    >
                      {gt`Supervision`}
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {deliveries.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
            {gt`Pull request deliveries`}
          </h3>
          <ul className="m-0 flex list-none flex-col divide-y divide-border/45 p-0">
            {deliveries.slice(0, MAX_VISIBLE_DELIVERIES).map((entry) => {
              const summary = entry.item.deliverySummary;
              const issue = entry.item.issue;
              const trackerLabel =
                issue?.provider === "meituan"
                  ? "ONES"
                  : issue?.provider === "github"
                    ? "GitHub"
                    : null;
              return (
                <li key={entry.key} className="py-2.5">
                  <button
                    type="button"
                    onClick={() => onOpenDelivery(entry)}
                    className="flex w-full cursor-pointer items-center justify-between gap-3 text-left outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span
                        data-privacy="title"
                        className="truncate text-sm font-medium text-foreground"
                      >
                        {entry.item.title}
                      </span>
                      <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                        {trackerLabel !== null && issue !== undefined ? (
                          <span data-privacy="title" className="font-mono text-2xs">
                            {trackerLabel} #{issue.id}
                          </span>
                        ) : null}
                        {summary !== undefined ? (
                          <span className="tabular-nums">
                            {gt`PR ${{ merged: summary.mergedPullRequests }}/${{ required: summary.requiredPullRequests }}`}
                          </span>
                        ) : null}
                      </span>
                    </div>
                    <ChevronRightIcon
                      aria-hidden
                      strokeWidth={1.5}
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {todos.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
            {gt`Ready to hand off`}
          </h3>
          <ul className="m-0 flex list-none flex-col divide-y divide-border/45 p-0">
            {todos.slice(0, MAX_VISIBLE_TODOS).map((entry) => (
              <li key={entry.key} className="flex items-center justify-between gap-3 py-2.5">
                <span
                  data-privacy="title"
                  className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                >
                  {entry.item.title}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => onHandOffTodo(entry.environmentId, entry.item)}
                >
                  {gt`Hand off`}
                  <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

export interface BotBriefViewProps {
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly onOpenRouter: (environmentId: EnvironmentId) => void;
  readonly onOpenReview: (environmentId: EnvironmentId, itemId?: string) => void;
  readonly onOpenWatchdog: (environmentId: EnvironmentId) => void;
  readonly onOpenLedger: (environmentId: EnvironmentId) => void;
  readonly onOpenLane: (environmentId: EnvironmentId, laneThreadId: ThreadId) => void;
}

export function BotBriefView({
  preferredEnvironmentId,
  onOpenRouter,
  onOpenReview,
  onOpenWatchdog,
  onOpenLedger,
  onOpenLane,
}: BotBriefViewProps) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const navigate = useNavigate();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);

  const visibleThreads = useQuietThreadShells();
  const projects = useProjects();
  const delegatedUnderParent = useDelegatedUnderParent();

  const [filterEnvironmentId, setFilterEnvironmentId] = useState<EnvironmentId | null>(null);
  const [handoffEnvironmentId, setHandoffEnvironmentId] = useState<EnvironmentId | null>(
    preferredEnvironmentId,
  );
  const [handoffDraft, setHandoffDraft] = useState("");
  const handoffInputRef = useRef<HTMLInputElement | null>(null);
  const [expandedUpdateGroups, setExpandedUpdateGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [memoryEnvironmentId, setMemoryEnvironmentId] = useState<EnvironmentId | null>(null);
  const [celebrating, setCelebrating] = useState(false);
  const celebrateTimerRef = useRef<number | null>(null);

  const botData = useAllEnvironmentsBotData({
    preferredEnvironmentId: filterEnvironmentId ?? handoffEnvironmentId ?? preferredEnvironmentId,
    celebrating,
  });

  const ambientOpen = useBotAmbientState().open;
  const handoffImages = useBotHandoffImages({
    enableWindowPaste: botData.targets.length > 0 && memoryEnvironmentId === null && !ambientOpen,
    focusInputRef: handoffInputRef,
  });

  const validFilterEnvId =
    filterEnvironmentId !== null &&
    botData.targets.some((target) => target.environmentId === filterEnvironmentId)
      ? filterEnvironmentId
      : null;

  const isGroupedMultiMachine = validFilterEnvId === null && botData.targets.length > 1;
  const filteredTargets =
    validFilterEnvId !== null
      ? botData.targets.filter((target) => target.environmentId === validFilterEnvId)
      : botData.targets;

  const dispatchTarget: BotEnvironmentOverviewEntry | null =
    (validFilterEnvId !== null
      ? botData.targets.find((target) => target.environmentId === validFilterEnvId)
      : handoffEnvironmentId !== null
        ? botData.targets.find((target) => target.environmentId === handoffEnvironmentId)
        : undefined) ??
    botData.activeTarget ??
    botData.targets[0] ??
    null;

  const environmentIds = botData.targets.map((target) => target.environmentId);
  const sortedEnvIdsKey = environmentIdsKey([...new Set(environmentIds)].toSorted());
  const workItemsByEnvironment = useAtomValue(workItemsByEnvironmentIdsAtom(sortedEnvIdsKey));

  const filteredNeedsYou =
    validFilterEnvId !== null
      ? botData.aggregated.needsYou.filter((entry) => entry.environmentId === validFilterEnvId)
      : botData.aggregated.needsYou;

  const filteredUpdates =
    validFilterEnvId !== null
      ? botData.aggregated.updates.filter((entry) => entry.environmentId === validFilterEnvId)
      : botData.aggregated.updates;

  const actions = useMultiEnvBotInboxActions({
    environmentIds,
    activeItems: botData.aggregated.needsYou,
    onRefreshEnvironment: botData.refreshEnvironment,
    onActionSettled: () => {
      if (filteredNeedsYou.length <= 1) {
        setCelebrating(true);
        if (celebrateTimerRef.current !== null) {
          window.clearTimeout(celebrateTimerRef.current);
        }
        celebrateTimerRef.current = window.setTimeout(() => {
          celebrateTimerRef.current = null;
          setCelebrating(false);
        }, 2000);
      }
    },
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the brief post-clear celebration timer on unmount
  useEffect(
    () => () => {
      if (celebrateTimerRef.current !== null) {
        window.clearTimeout(celebrateTimerRef.current);
        celebrateTimerRef.current = null;
      }
    },
    [],
  );

  const filteredReceipts =
    validFilterEnvId !== null
      ? actions.settledReceipts.filter((receipt) => receipt.environmentId === validFilterEnvId)
      : actions.settledReceipts;

  const decisionEntries = buildDecisionStreamEntries(
    filteredNeedsYou,
    filteredReceipts,
    actions.receiptsByKey,
  );
  const {
    indexedEntries: indexedDecisionEntries,
    pendingEntries,
    pendingCount,
  } = indexDecisionStreamEntries(decisionEntries);
  const settledSessionCount = filteredReceipts.filter((receipt) => receipt.suppressPending).length;

  const existingLaneKeys = collectExistingBotLaneKeys(botData.targets);
  const activeThreadRows = deriveBotSupervisedThreadRows({
    targets: filteredTargets,
    visibleThreads,
    projects,
    delegatedUnderParent,
  });

  const deliveries: ScopedWorkItemEntry[] = [];
  const todos: ScopedWorkItemEntry[] = [];
  for (const target of filteredTargets) {
    const items = workItemsByEnvironment.get(target.environmentId);
    if (items === undefined || items.length === 0) continue;
    const partition = partitionBotLedgerItems(items, { nowMs, includeHistory: false });
    for (const entry of partition.activeDeliveries) {
      deliveries.push({
        key: `${target.environmentId}:${entry.item.id}`,
        environmentId: target.environmentId,
        environmentLabel: target.label,
        item: entry.item,
      });
    }
    for (const todo of partition.todos) {
      todos.push({
        key: `${target.environmentId}:${todo.id}`,
        environmentId: target.environmentId,
        environmentLabel: target.label,
        item: todo,
      });
    }
  }
  deliveries.sort(
    (left, right) => Date.parse(right.item.updatedAt) - Date.parse(left.item.updatedAt),
  );
  todos.sort((left, right) => Date.parse(right.item.updatedAt) - Date.parse(left.item.updatedAt));

  const runningCount = activeThreadRows.filter((row) => row.status === "running").length;
  const machineKindByEnvId = new Map(
    botData.targets.map((target) => [target.environmentId, target.machineKind]),
  );
  const primaryBotName =
    dispatchTarget?.botName ?? botData.activeTarget?.botName ?? m(DEFAULT_BOT_NAME_MSG);
  const dateLabel = formatEditorialDate(nowMs, locale);

  const mastheadLead = formatBotBriefMastheadLead(
    {
      runningCount,
      pendingCount,
      settledSessionCount,
      botName: primaryBotName,
    },
    m,
  );

  const mastheadSingleTarget =
    validFilterEnvId !== null || botData.targets.length === 1 ? dispatchTarget : null;
  const connectedMultiSummary =
    mastheadSingleTarget === null && botData.targets.length > 1
      ? gt`${plural(
          { count: botData.targets.length },
          {
            one: part`${{ count: botData.targets.length }} machine connected`,
            other: part`${{ count: botData.targets.length }} machines connected`,
          },
        )}`
      : "";

  const canSubmitHandoff =
    (handoffDraft.trim().length > 0 || handoffImages.images.length > 0) &&
    handoffImages.preparingCount === 0 &&
    dispatchTarget !== null;

  const submitHandoff = () => {
    const trimmed = handoffDraft.trim();
    if (handoffImages.preparingCount > 0 || dispatchTarget === null) return;
    if (trimmed.length === 0 && handoffImages.images.length === 0) return;
    const images = handoffImages.takeImages();
    queueBotHandoff(
      dispatchTarget.environmentId,
      trimmed,
      images.length > 0 ? { images } : undefined,
    );
    setHandoffDraft("");
    onOpenRouter(dispatchTarget.environmentId);
  };

  const handleHandoffKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey) {
      if (canSubmitHandoff) {
        event.preventDefault();
        submitHandoff();
      }
    }
  };

  const handOffTodo = (environmentId: EnvironmentId, todo: WorkItemSummary) => {
    const project =
      todo.projectId !== undefined
        ? projects.find(
            (candidate) =>
              candidate.environmentId === environmentId &&
              candidate.id === todo.projectId &&
              !candidate.isScratch,
          )
        : undefined;
    const prompt = buildBotWorkItemPrompt(
      {
        title: todo.title,
        workItemId: todo.id,
        ...(project?.title ? { projectTitle: project.title } : {}),
        intent: "implement",
      },
      m,
    );
    queueBotHandoff(environmentId, prompt);
    onOpenRouter(environmentId);
  };

  const openThreadRow = (row: BotSupervisedThreadRow) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(row.environmentId, row.threadId)),
    });
  };

  const openDeliveryEntry = (entry: ScopedWorkItemEntry) => {
    void navigate({
      to: "/bot",
      search: {
        env: entry.environmentId,
        view: "ledger",
        workItemId: entry.item.id,
      },
    });
  };

  const toggleUpdatesExpanded = (groupKey: string) => {
    setExpandedUpdateGroups((current) => {
      const next = new Set(current);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  };

  const soloEnvironment = (environmentId: EnvironmentId) => {
    setFilterEnvironmentId(environmentId);
    setHandoffEnvironmentId(environmentId);
  };

  const firstPending = pendingEntries[0]?.scopedItem;
  const switcherItems: BotEnvironmentSwitcherItem[] =
    botData.targets.length > 1
      ? botData.targets.map((target) => {
          const envSummary = botData.aggregated.byEnvironment.get(target.environmentId);
          return {
            environmentId: target.environmentId,
            label: target.label,
            machineKind: target.machineKind,
            status: resolveBotEnvironmentSwitcherStatus({
              environmentId: target.environmentId,
              settings: target.settings,
              threads: visibleThreads,
              ...(target.overview !== null && envSummary !== undefined
                ? {
                    overviewPendingCount: envSummary.pendingCount,
                    overviewHasDanger: envSummary.hasDanger,
                  }
                : {}),
            }),
          };
        })
      : [];

  const machineSections = isGroupedMultiMachine
    ? filteredTargets
        .map((target) => {
          const envNeedsYou = filteredNeedsYou.filter(
            (entry) => entry.environmentId === target.environmentId,
          );
          const envReceipts = filteredReceipts.filter(
            (receipt) => receipt.environmentId === target.environmentId,
          );
          const envDecisionEntries = indexDecisionStreamEntries(
            buildDecisionStreamEntries(envNeedsYou, envReceipts, actions.receiptsByKey),
          );
          const envUpdates = filteredUpdates.filter(
            (entry) => entry.environmentId === target.environmentId,
          );
          const envThreads = activeThreadRows.filter(
            (row) => row.environmentId === target.environmentId,
          );
          const envDeliveries = deliveries.filter(
            (entry) => entry.environmentId === target.environmentId,
          );
          const envTodos = todos.filter((entry) => entry.environmentId === target.environmentId);
          const envSummary = botData.aggregated.byEnvironment.get(target.environmentId);
          const rawLatestMessage = target.overview?.latestRouterMessage;
          const latestMessage =
            rawLatestMessage !== undefined && formatBotBriefPlainText(rawLatestMessage.text) !== ""
              ? rawLatestMessage
              : undefined;
          const hasRecentLatestMessage = isBotLatestMessageRecent(latestMessage, nowMs);
          const envRunningCount = envThreads.filter((row) => row.status === "running").length;
          const hasDanger =
            envSummary?.hasDanger === true || envThreads.some((row) => row.status === "failed");
          const hasContent =
            envDecisionEntries.indexedEntries.length > 0 ||
            hasRecentLatestMessage ||
            envUpdates.length > 0 ||
            envThreads.length > 0 ||
            envDeliveries.length > 0 ||
            envTodos.length > 0 ||
            target.loading;
          const urgency = hasDanger
            ? 0
            : envDecisionEntries.pendingCount > 0
              ? 1
              : envUpdates.length > 0 || envRunningCount > 0
                ? 2
                : hasContent
                  ? 3
                  : 4;
          return {
            target,
            envDecisionEntries,
            envUpdates,
            envThreads,
            envDeliveries,
            envTodos,
            latestMessage,
            envRunningCount,
            hasDanger,
            hasContent,
            urgency,
          };
        })
        .toSorted((left, right) => left.urgency - right.urgency)
    : [];

  const activeMachineSections = machineSections.filter((section) => section.hasContent);
  const quietMachineSections = machineSections.filter((section) => !section.hasContent);

  const rawSingleTargetLatestMessage = !isGroupedMultiMachine
    ? filteredTargets[0]?.overview?.latestRouterMessage
    : undefined;
  const singleTargetLatestMessage =
    rawSingleTargetLatestMessage !== undefined &&
    formatBotBriefPlainText(rawSingleTargetLatestMessage.text) !== ""
      ? rawSingleTargetLatestMessage
      : undefined;

  return (
    <div data-bot-brief-view className="flex h-full min-h-0 flex-col bg-background">
      <header className={cn(BOT_TOPBAR_ROW_CLASS, "relative @container/chat-header")}>
        <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2 overflow-hidden">
            <BotPetIcon
              petStyle={dispatchTarget?.effectivePetStyle}
              environmentId={dispatchTarget?.environmentId}
              visualState={botData.visualState}
            />
            <h2 className="sr-only min-w-0 truncate text-sm font-semibold text-foreground @[480px]/chat-header:not-sr-only">
              {primaryBotName}
            </h2>
            <span className="flex min-w-0 items-center gap-2 [-webkit-app-region:no-drag]">
              <BotViewModeToggle
                activeView="brief"
                chatDisabled={dispatchTarget === null}
                onOpenChat={() => {
                  if (dispatchTarget !== null) onOpenRouter(dispatchTarget.environmentId);
                }}
              />
              {switcherItems.length > 1 ? (
                <BotEnvironmentSwitcher
                  allowAll
                  items={switcherItems}
                  activeEnvironmentId={validFilterEnvId}
                  onSelectEnvironment={(nextEnvironmentId) => {
                    setFilterEnvironmentId(nextEnvironmentId);
                    if (nextEnvironmentId !== null) {
                      setHandoffEnvironmentId(nextEnvironmentId);
                    }
                  }}
                />
              ) : null}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
            {dispatchTarget !== null ? (
              <BotRouterOverflowMenu
                environmentId={dispatchTarget.environmentId}
                triggerVariant="brief"
                onOpenMemory={() => setMemoryEnvironmentId(dispatchTarget.environmentId)}
                onOpenLedger={() => onOpenLedger(dispatchTarget.environmentId)}
                onOpenWatchdog={() => onOpenWatchdog(dispatchTarget.environmentId)}
              />
            ) : null}
          </div>
        </div>
      </header>

      <ScrollArea className="min-h-0 flex-1">
        <main className="mx-auto flex w-full max-w-[680px] flex-col gap-9 px-6 py-8 sm:px-8 sm:py-10">
          <section
            aria-label={gt`Daily brief overview`}
            className="flex items-start justify-between gap-6"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span>{dateLabel}</span>
                {mastheadSingleTarget !== null ? (
                  <BotEnvironmentTag
                    label={mastheadSingleTarget.label}
                    machineKind={mastheadSingleTarget.machineKind}
                    size="xs"
                  />
                ) : connectedMultiSummary !== "" ? (
                  <>
                    <span aria-hidden>·</span>
                    <span>{connectedMultiSummary}</span>
                  </>
                ) : null}
              </div>
              <h1 className="text-xl font-semibold tracking-tight leading-snug text-foreground sm:text-2xl">
                {mastheadLead}
              </h1>
            </div>
            <div className="shrink-0 pt-1">
              <BotPetIcon
                petStyle={dispatchTarget?.effectivePetStyle}
                environmentId={dispatchTarget?.environmentId}
                visualState={botData.visualState}
                iconClassName="size-10"
              />
            </div>
          </section>

          {isGroupedMultiMachine ? (
            <div data-bot-brief-grouped-machines="" className="flex flex-col gap-8 pb-4">
              {firstPending !== undefined && pendingCount > 1 ? (
                <div className="flex items-center justify-end border-t border-border/60 pt-4 -mb-4">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => onOpenReview(firstPending.environmentId, firstPending.item.id)}
                  >
                    {gt`Focus review`}
                    <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                  </Button>
                </div>
              ) : null}
              {activeMachineSections.map((section) => {
                const { target } = section;
                const dotClass = section.hasDanger
                  ? "bg-destructive"
                  : section.envDecisionEntries.pendingCount > 0
                    ? "bg-warning"
                    : section.envRunningCount > 0
                      ? "bg-info"
                      : "bg-muted-foreground/45";
                const metaParts: string[] = [];
                if (section.envDecisionEntries.pendingCount > 0) {
                  metaParts.push(
                    gt`${plural(
                      { count: section.envDecisionEntries.pendingCount },
                      {
                        one: part`${{ count: section.envDecisionEntries.pendingCount }} pending`,
                        other: part`${{ count: section.envDecisionEntries.pendingCount }} pending`,
                      },
                    )}`,
                  );
                }
                if (section.envUpdates.length > 0) {
                  metaParts.push(
                    gt`${plural(
                      { count: section.envUpdates.length },
                      {
                        one: part`${{ count: section.envUpdates.length }} update`,
                        other: part`${{ count: section.envUpdates.length }} updates`,
                      },
                    )}`,
                  );
                }
                if (section.envRunningCount > 0) {
                  metaParts.push(
                    gt`${plural(
                      { count: section.envRunningCount },
                      {
                        one: part`${{ count: section.envRunningCount }} running`,
                        other: part`${{ count: section.envRunningCount }} running`,
                      },
                    )}`,
                  );
                }
                return (
                  <section
                    key={target.environmentId}
                    data-bot-brief-machine-section={target.environmentId}
                    aria-label={target.label}
                    className="flex flex-col gap-5 border-t border-border/60 pt-6"
                  >
                    <header className="flex items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          aria-hidden
                          className={cn("size-2 shrink-0 rounded-full", dotClass)}
                        />
                        <EnvironmentMachineIcon
                          aria-hidden
                          kind={target.machineKind}
                          strokeWidth={1.5}
                          className="size-4 shrink-0 text-muted-foreground"
                        />
                        <h2
                          data-privacy="project"
                          className="truncate text-sm font-semibold text-foreground"
                        >
                          {target.label}
                        </h2>
                        {metaParts.length > 0 ? (
                          <span className="truncate text-xs tabular-nums text-muted-foreground">
                            {metaParts.join(" · ")}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => soloEnvironment(target.environmentId)}
                        >
                          {gt({ context: "filter bot brief to one machine" })`Only`}
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => onOpenRouter(target.environmentId)}
                        >
                          <MessageSquareIcon aria-hidden strokeWidth={1.5} />
                          {gt`Chat`}
                        </Button>
                      </div>
                    </header>

                    {section.latestMessage !== undefined ? (
                      <BriefLatestMessageCard
                        botName={target.botName}
                        message={section.latestMessage}
                        onOpenChat={() => onOpenRouter(target.environmentId)}
                      />
                    ) : null}

                    {section.envDecisionEntries.indexedEntries.length > 0 ? (
                      <div className="flex flex-col">
                        {section.envDecisionEntries.indexedEntries.map(
                          ({ entry, displayIndex }) => {
                            if (entry.kind === "settled") {
                              return (
                                <BotSettledReceiptRow
                                  key={entry.key}
                                  receipt={entry.receipt}
                                  showEnvironment={false}
                                  environmentMachineKind={target.machineKind}
                                  density="editorial"
                                  onOpenThread={
                                    entry.receipt.targetThreadId !== null
                                      ? () =>
                                          actions.openThread(
                                            entry.receipt.environmentId,
                                            entry.receipt.targetThreadId!,
                                          )
                                      : undefined
                                  }
                                />
                              );
                            }
                            const meta = resolveBotInboxItemMetadata({
                              environmentId: entry.scopedItem.environmentId,
                              targetThreadId: entry.scopedItem.item.targetThreadId,
                              deliveryProjectId: entry.scopedItem.item.delivery?.projectId,
                              item: entry.scopedItem.item,
                              visibleThreads,
                              projects,
                            });
                            return (
                              <BotDecisionItem
                                key={entry.key}
                                scopedItem={entry.scopedItem}
                                index={displayIndex}
                                actions={actions}
                                existingLaneKeys={existingLaneKeys}
                                projectTitle={meta.projectTitle}
                                pullRequestRef={meta.pullRequestRef}
                                pullRequestUrl={meta.pullRequestUrl}
                                showEnvironment={false}
                                environmentMachineKind={target.machineKind}
                                density="editorial"
                                inlineReceipt={entry.receipt}
                              />
                            );
                          },
                        )}
                      </div>
                    ) : section.target.loading ? (
                      <p className="flex items-center gap-2 text-sm text-muted-foreground">
                        <Spinner size="xs" />
                        <span>{gt`Loading decisions…`}</span>
                      </p>
                    ) : null}

                    {section.envUpdates.length > 0 ? (
                      <div className="flex flex-col gap-1">
                        <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                          {gt`Key updates`}
                        </h3>
                        <BriefUpdatesList
                          updates={section.envUpdates}
                          actions={actions}
                          expanded={expandedUpdateGroups.has(target.environmentId)}
                          onToggleExpanded={() => toggleUpdatesExpanded(target.environmentId)}
                        />
                      </div>
                    ) : null}

                    {section.envThreads.length > 0 ||
                    section.envDeliveries.length > 0 ||
                    section.envTodos.length > 0 ? (
                      <BriefProgressContent
                        activeThreadRows={section.envThreads}
                        deliveries={section.envDeliveries}
                        todos={section.envTodos}
                        onOpenThread={openThreadRow}
                        onOpenLane={onOpenLane}
                        onOpenDelivery={openDeliveryEntry}
                        onHandOffTodo={handOffTodo}
                      />
                    ) : null}
                  </section>
                );
              })}

              {quietMachineSections.length > 0 ? (
                <section
                  aria-label={gt`Quiet machines`}
                  className="flex flex-col gap-2 border-t border-border/60 pt-6"
                >
                  <h2 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                    {gt`Standing by`}
                  </h2>
                  <ul className="m-0 flex list-none flex-col divide-y divide-border/45 p-0">
                    {quietMachineSections.map(({ target }) => (
                      <li
                        key={target.environmentId}
                        data-bot-brief-machine-section={target.environmentId}
                        className="flex items-center justify-between gap-3 py-2.5"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span
                            aria-hidden
                            className="size-1.5 shrink-0 rounded-full bg-muted-foreground/35"
                          />
                          <EnvironmentMachineIcon
                            aria-hidden
                            kind={target.machineKind}
                            strokeWidth={1.5}
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                          <span
                            data-privacy="project"
                            className="truncate text-sm font-medium text-foreground"
                          >
                            {target.label}
                          </span>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {gt`Nothing waiting`}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1">
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => soloEnvironment(target.environmentId)}
                          >
                            {gt({ context: "filter bot brief to one machine" })`Only`}
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => onOpenRouter(target.environmentId)}
                          >
                            {gt`Chat`}
                          </Button>
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-9 pb-4">
              {singleTargetLatestMessage !== undefined && dispatchTarget !== null ? (
                <BriefLatestMessageCard
                  botName={dispatchTarget.botName}
                  message={singleTargetLatestMessage}
                  onOpenChat={() => onOpenRouter(dispatchTarget.environmentId)}
                />
              ) : null}

              <section
                aria-labelledby="bot-brief-decisions-heading"
                className="flex flex-col gap-3 border-t border-border/60 pt-7"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <span className="font-mono text-xs tabular-nums text-muted-foreground">01</span>
                    <h2
                      id="bot-brief-decisions-heading"
                      className="text-sm font-semibold text-foreground"
                    >
                      {gt`Needs your call now`}
                    </h2>
                    {pendingCount > 0 ? (
                      <Badge variant="warning" size="sm">
                        {pendingCount}
                      </Badge>
                    ) : null}
                  </div>
                  {firstPending !== undefined && pendingCount > 1 ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => onOpenReview(firstPending.environmentId, firstPending.item.id)}
                    >
                      {gt`Focus review`}
                      <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                    </Button>
                  ) : null}
                </div>

                {indexedDecisionEntries.length === 0 &&
                filteredTargets.some((target) => target.loading) ? (
                  <p className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
                    <Spinner size="xs" />
                    <span>{gt`Loading decisions…`}</span>
                  </p>
                ) : indexedDecisionEntries.length === 0 ? (
                  <p className="py-2 text-sm text-muted-foreground">
                    {gt`All caught up: no approvals, questions, or blockers waiting right now.`}
                  </p>
                ) : (
                  <div className="flex flex-col">
                    {indexedDecisionEntries.map(({ entry, displayIndex }) => {
                      if (entry.kind === "settled") {
                        return (
                          <BotSettledReceiptRow
                            key={entry.key}
                            receipt={entry.receipt}
                            showEnvironment={false}
                            environmentMachineKind={machineKindByEnvId.get(
                              entry.receipt.environmentId,
                            )}
                            density="editorial"
                            onOpenThread={
                              entry.receipt.targetThreadId !== null
                                ? () =>
                                    actions.openThread(
                                      entry.receipt.environmentId,
                                      entry.receipt.targetThreadId!,
                                    )
                                : undefined
                            }
                          />
                        );
                      }
                      const meta = resolveBotInboxItemMetadata({
                        environmentId: entry.scopedItem.environmentId,
                        targetThreadId: entry.scopedItem.item.targetThreadId,
                        deliveryProjectId: entry.scopedItem.item.delivery?.projectId,
                        item: entry.scopedItem.item,
                        visibleThreads,
                        projects,
                      });
                      return (
                        <BotDecisionItem
                          key={entry.key}
                          scopedItem={entry.scopedItem}
                          index={displayIndex}
                          actions={actions}
                          existingLaneKeys={existingLaneKeys}
                          projectTitle={meta.projectTitle}
                          pullRequestRef={meta.pullRequestRef}
                          pullRequestUrl={meta.pullRequestUrl}
                          showEnvironment={false}
                          environmentMachineKind={machineKindByEnvId.get(
                            entry.scopedItem.environmentId,
                          )}
                          density="editorial"
                          inlineReceipt={entry.receipt}
                        />
                      );
                    })}
                  </div>
                )}
              </section>

              {filteredUpdates.length > 0 ? (
                <section
                  aria-labelledby="bot-brief-updates-heading"
                  className="flex flex-col gap-2 border-t border-border/60 pt-7"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="font-mono text-xs tabular-nums text-muted-foreground">02</span>
                    <h2
                      id="bot-brief-updates-heading"
                      className="text-sm font-semibold text-foreground"
                    >
                      {gt`Key updates`}
                    </h2>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {filteredUpdates.length}
                    </span>
                  </div>
                  <BriefUpdatesList
                    updates={filteredUpdates}
                    actions={actions}
                    expanded={expandedUpdateGroups.has("__single__")}
                    onToggleExpanded={() => toggleUpdatesExpanded("__single__")}
                  />
                </section>
              ) : null}

              <section
                aria-labelledby="bot-brief-progress-heading"
                className="flex flex-col gap-5 border-t border-border/60 pt-7"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <span className="font-mono text-xs tabular-nums text-muted-foreground">
                      {filteredUpdates.length > 0 ? "03" : "02"}
                    </span>
                    <h2
                      id="bot-brief-progress-heading"
                      className="text-sm font-semibold text-foreground"
                    >
                      {gt`Background progress`}
                    </h2>
                  </div>
                  {dispatchTarget !== null ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => onOpenLedger(dispatchTarget.environmentId)}
                    >
                      {gt`Delivery ledger`}
                      <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                    </Button>
                  ) : null}
                </div>

                {activeThreadRows.length === 0 && deliveries.length === 0 && todos.length === 0 ? (
                  <p className="py-1 text-sm text-muted-foreground">
                    {gt`No supervised threads, active deliveries, or queued todos right now.`}
                  </p>
                ) : (
                  <BriefProgressContent
                    activeThreadRows={activeThreadRows}
                    deliveries={deliveries}
                    todos={todos}
                    onOpenThread={openThreadRow}
                    onOpenLane={onOpenLane}
                    onOpenDelivery={openDeliveryEntry}
                    onHandOffTodo={handOffTodo}
                  />
                )}
              </section>
            </div>
          )}
        </main>
      </ScrollArea>

      {dispatchTarget !== null ? (
        <footer className="shrink-0 border-t border-border/60 bg-background px-4 py-3 sm:px-6">
          <div className="mx-auto flex w-full max-w-[680px] items-center gap-2">
            {isGroupedMultiMachine ? (
              <Menu>
                <MenuTrigger render={<Button size="xs" variant="outline" />}>
                  <EnvironmentMachineIcon
                    aria-hidden
                    kind={dispatchTarget.machineKind}
                    strokeWidth={1.5}
                    className="size-3 shrink-0 text-muted-foreground"
                  />
                  <span data-privacy="project" className="max-w-28 truncate">
                    {dispatchTarget.label}
                  </span>
                  <ChevronDownIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
                </MenuTrigger>
                <MenuPopup align="start">
                  {botData.targets.map((target) => (
                    <MenuItem
                      key={target.environmentId}
                      onClick={() => {
                        const next = applyBotBriefHandoffSelection({
                          activeFilterEnvId: validFilterEnvId,
                          selectedHandoffEnvId: target.environmentId,
                        });
                        setHandoffEnvironmentId(next.nextHandoffEnvId);
                        if (validFilterEnvId !== null) {
                          setFilterEnvironmentId(next.nextFilterEnvId);
                        }
                      }}
                    >
                      <EnvironmentMachineIcon
                        aria-hidden
                        kind={target.machineKind}
                        strokeWidth={1.5}
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <span data-privacy="project">{target.label}</span>
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            ) : null}

            <div
              onPaste={handoffImages.handlePaste}
              {...handoffImages.dragHandlers}
              className={cn(
                "flex min-w-0 flex-1 flex-col gap-2 rounded-xl border border-input bg-background px-3 py-1.5 transition-colors focus-within:border-ring",
                handoffImages.isDragOver && "border-ring bg-accent/25",
              )}
            >
              <BotHandoffImageStrip
                images={handoffImages.images}
                preparingCount={handoffImages.preparingCount}
                onRemove={handoffImages.removeImage}
                className="pt-1"
              />
              <div className="flex min-w-0 items-center gap-2">
                <input
                  ref={handoffInputRef}
                  type="text"
                  value={handoffDraft}
                  data-bot-brief-handoff-input
                  onChange={(event) => setHandoffDraft(event.target.value)}
                  onKeyDown={handleHandoffKeyDown}
                  placeholder={gt`Assign a note or task to ${{ name: dispatchTarget.botName }}…`}
                  aria-label={gt`Assign a task to ${{ name: dispatchTarget.botName }}`}
                  className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-placeholder"
                />
                {canSubmitHandoff ? (
                  <Button size="xs" variant="default" onClick={submitHandoff}>
                    {gt`Send`}
                    <CornerDownLeftIcon aria-hidden strokeWidth={1.5} />
                  </Button>
                ) : null}
              </div>
            </div>

            <Button
              size="sm"
              variant="ghost"
              onClick={() => onOpenRouter(dispatchTarget.environmentId)}
            >
              <MessageSquareIcon aria-hidden strokeWidth={1.5} />
              <span className="hidden sm:inline">{gt`Chat`}</span>
            </Button>
          </div>
        </footer>
      ) : null}

      {memoryEnvironmentId !== null ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setMemoryEnvironmentId(null);
          }}
        >
          <DialogPopup>
            <DialogTitle className="sr-only">{gt`Memory & instructions`}</DialogTitle>
            <DialogPanel>
              <BotMemoryInstructionsPanel environmentId={memoryEnvironmentId} />
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      ) : null}
    </div>
  );
}
