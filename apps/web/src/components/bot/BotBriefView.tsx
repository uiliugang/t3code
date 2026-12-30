import { useAtomValue } from "@effect/atom-react";
import { formatBotInboxSummary } from "@t3tools/client-runtime/bot-inbox";
import { partitionBotLedgerItems } from "@t3tools/client-runtime/bot-ledger";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ThreadId,
  ThreadPullRequestLink,
  WorkItemSummary,
} from "@t3tools/contracts";
import { wechatStatusMessages } from "@t3tools/shared/wechat";
import { useNavigate } from "@tanstack/react-router";
import { msg, part, plural, useGT, useLocale, useMessages } from "gt-react";
import {
  ActivityIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  ArrowUpRightIcon,
  BookOpenIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  GitBranchIcon,
  LayersIcon,
  MessageCircleIcon,
  SettingsIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { DEFAULT_BOT_NAME_MSG } from "../../lib/bot";
import { buildBotWorkItemPrompt, queueBotHandoff } from "../../lib/botHandoff";
import { cn } from "../../lib/utils";
import { isSensitiveBranchName } from "../../privacy/privacyMode";
import { useDelegatedUnderParent, useProjects, useQuietThreadShells } from "../../state/entities";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import {
  BOT_ACTIVE_ROW_DOT_CLASS,
  BotAutonomyBoundaryRows,
  BotEnvironmentTag,
  BotMemoryPreviewList,
  collectExistingBotLaneKeys,
  deriveBotSupervisedThreadRows,
  formatBotSupervisedThreadStatusLabel,
  indexDecisionStreamEntries,
  resolveBotInboxItemMetadata,
  useBotBrainMachineState,
  workItemsByEnvironmentIdsAtom,
} from "./botBriefShared";
import { BotDecisionItem, BotSettledReceiptRow } from "./BotDecisionItem";
import { BotHandoffImageStrip, useBotHandoffImages } from "./BotHandoffImages";
import { useBotAmbientState } from "./botAmbientStore";
import { BotMemoryInstructionsPanel } from "./BotMemoryInstructionsPanel";
import { BotPetIcon } from "./BotPetIcon";
import { applyBotBriefHandoffSelection, formatBotBriefMastheadLead } from "./botSuperAgent.logic";
import { BOT_TOPBAR_ROW_CLASS } from "./botTopbar";
import {
  useAllEnvironmentsBotData,
  type BotEnvironmentOverviewEntry,
} from "./useAllEnvironmentsBotData";
import {
  buildDecisionStreamEntries,
  useMultiEnvBotInboxActions,
} from "./useMultiEnvBotInboxActions";

const MAX_MEMORY_PREVIEW = 4;
const MAX_VISIBLE_DELIVERIES = 6;
const MAX_VISIBLE_TODOS = 6;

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
  const navigateToMainApp = useNavigateToMainApp();
  const nowMs = Date.parse(useNowMinute());

  const visibleThreads = useQuietThreadShells();
  const projects = useProjects();
  const delegatedUnderParent = useDelegatedUnderParent();

  const [filterEnvironmentId, setFilterEnvironmentId] = useState<EnvironmentId | null>(null);
  const [handoffEnvironmentId, setHandoffEnvironmentId] = useState<EnvironmentId | null>(
    preferredEnvironmentId,
  );
  const [handoffDraft, setHandoffDraft] = useState("");
  const handoffInputRef = useRef<HTMLInputElement | null>(null);
  const [updatesOpen, setUpdatesOpen] = useState(false);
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
  const { indexedEntries: indexedDecisionEntries, pendingCount } =
    indexDecisionStreamEntries(decisionEntries);
  const settledSessionCount = filteredReceipts.filter((receipt) => receipt.suppressPending).length;

  const existingLaneKeys = collectExistingBotLaneKeys(botData.targets);
  const activeThreadRows = deriveBotSupervisedThreadRows({
    targets: filteredTargets,
    visibleThreads,
    projects,
    delegatedUnderParent,
  });

  // Aggregate active PR deliveries and quick-handoff todos across filtered environments.
  const deliveries: Array<{
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly item: WorkItemSummary;
  }> = [];
  const todos: Array<{
    readonly key: string;
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly item: WorkItemSummary;
  }> = [];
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
  const showEnvironmentMeta = botData.targets.length > 1;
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

  const firstPending = filteredNeedsYou[0];

  return (
    <div data-bot-brief-view className="flex h-full min-h-0 flex-col bg-background">
      <header
        className={cn(BOT_TOPBAR_ROW_CLASS, "justify-between gap-2 border-b border-border/60")}
      >
        <div className="flex min-w-0 items-center gap-2 [-webkit-app-region:no-drag]">
          <Button type="button" size="xs" variant="ghost" onClick={() => void navigateToMainApp()}>
            <ArrowLeftIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
            {gt`Back`}
          </Button>
          <span aria-hidden className="text-border">
            /
          </span>
          <span className="truncate text-sm font-semibold text-foreground">{primaryBotName}</span>

          {botData.targets.length > 1 ? (
            <div
              role="group"
              aria-label={gt`Filter by machine`}
              className="hidden items-center gap-1.5 ps-1 md:flex"
            >
              <button
                type="button"
                aria-pressed={validFilterEnvId === null}
                onClick={() => setFilterEnvironmentId(null)}
                className={cn(
                  "inline-flex h-6 cursor-pointer items-center rounded-md border px-2 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  validFilterEnvId === null
                    ? "border-foreground bg-foreground text-background"
                    : "border-border/70 bg-muted/45 text-foreground/80 hover:border-border hover:bg-muted/70 hover:text-foreground",
                )}
              >
                {gt`All machines`}
              </button>
              {botData.targets.map((target) => {
                const envSummary = botData.aggregated.byEnvironment.get(target.environmentId);
                const selected = validFilterEnvId === target.environmentId;
                return (
                  <button
                    key={target.environmentId}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setFilterEnvironmentId(target.environmentId);
                      setHandoffEnvironmentId(target.environmentId);
                    }}
                    className={cn(
                      "inline-flex h-6 max-w-36 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      selected
                        ? "border-foreground bg-foreground text-background"
                        : "border-border/70 bg-muted/45 text-foreground/80 hover:border-border hover:bg-muted/70 hover:text-foreground",
                    )}
                  >
                    <EnvironmentMachineIcon
                      aria-hidden
                      kind={target.machineKind}
                      strokeWidth={1.5}
                      className={cn(
                        "size-3 shrink-0",
                        selected ? "text-background/80" : "text-muted-foreground",
                      )}
                    />
                    <span data-privacy="project" className="truncate">
                      {target.label}
                    </span>
                    {envSummary?.hasDanger ? (
                      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />
                    ) : (envSummary?.pendingCount ?? 0) > 0 ? (
                      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
                    ) : null}
                    {(envSummary?.pendingCount ?? 0) > 0 ? (
                      <span className="tabular-nums opacity-80">{envSummary?.pendingCount}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
          <div
            role="group"
            aria-label={gt`Bot view mode`}
            className="inline-flex items-center rounded-lg bg-muted/65 p-0.5"
          >
            <button
              type="button"
              aria-current="page"
              className="inline-flex h-6 cursor-default items-center rounded-md bg-background px-2.5 text-xs font-medium text-foreground shadow-2xs"
            >
              {gt`Brief`}
            </button>
            <button
              type="button"
              disabled={dispatchTarget === null}
              onClick={() => {
                if (dispatchTarget !== null) onOpenRouter(dispatchTarget.environmentId);
              }}
              className="inline-flex h-6 cursor-pointer items-center rounded-md px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              {gt`Chat`}
            </button>
          </div>

          {dispatchTarget !== null ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-bot-brief-overflow
                    aria-label={gt`More Bot options`}
                  />
                }
              >
                <EllipsisIcon className="size-4" aria-hidden strokeWidth={1.5} />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem
                  onClick={() => {
                    if (dispatchTarget !== null) {
                      setMemoryEnvironmentId(dispatchTarget.environmentId);
                    }
                  }}
                >
                  <BookOpenIcon aria-hidden strokeWidth={1.5} />
                  {gt`Memory & instructions`}
                </MenuItem>
                <MenuItem onClick={() => onOpenLedger(dispatchTarget.environmentId)}>
                  <LayersIcon aria-hidden strokeWidth={1.5} />
                  {gt`Delivery ledger`}
                </MenuItem>
                <MenuItem onClick={() => void navigate({ to: "/settings/scheduled-tasks" })}>
                  <CalendarClockIcon aria-hidden strokeWidth={1.5} />
                  {gt`Scheduled tasks`}
                </MenuItem>
                <MenuItem onClick={() => void navigate({ to: "/settings/access" })}>
                  <MessageCircleIcon aria-hidden strokeWidth={1.5} />
                  {gt`WeChat & channels`}
                </MenuItem>
                <MenuItem onClick={() => onOpenWatchdog(dispatchTarget.environmentId)}>
                  <ActivityIcon aria-hidden strokeWidth={1.5} />
                  {gt`Watchdog diagnostics`}
                </MenuItem>
                <MenuSeparator />
                <MenuItem onClick={() => void navigate({ to: "/settings/bot" })}>
                  <SettingsIcon aria-hidden strokeWidth={1.5} />
                  {gt`Bot settings`}
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
      </header>

      <ScrollArea className="min-h-0 flex-1">
        <main className="mx-auto flex w-full max-w-[680px] flex-col gap-10 px-6 py-8 sm:px-8 sm:py-10">
          {botData.targets.length > 1 ? (
            <div
              role="group"
              aria-label={gt`Filter by machine`}
              className="flex flex-wrap items-center gap-1.5 md:hidden"
            >
              <button
                type="button"
                aria-pressed={validFilterEnvId === null}
                onClick={() => setFilterEnvironmentId(null)}
                className={cn(
                  "inline-flex h-6 cursor-pointer items-center rounded-md border px-2 text-2xs font-medium transition-colors",
                  validFilterEnvId === null
                    ? "border-foreground bg-foreground text-background"
                    : "border-border/70 bg-muted/45 text-foreground/80 hover:border-border hover:bg-muted/70 hover:text-foreground",
                )}
              >
                {gt`All machines`}
              </button>
              {botData.targets.map((target) => {
                const selected = validFilterEnvId === target.environmentId;
                return (
                  <button
                    key={target.environmentId}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setFilterEnvironmentId(target.environmentId);
                      setHandoffEnvironmentId(target.environmentId);
                    }}
                    className={cn(
                      "inline-flex h-6 max-w-36 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-2xs font-medium transition-colors",
                      selected
                        ? "border-foreground bg-foreground text-background"
                        : "border-border/70 bg-muted/45 text-foreground/80 hover:border-border hover:bg-muted/70 hover:text-foreground",
                    )}
                  >
                    <EnvironmentMachineIcon
                      aria-hidden
                      kind={target.machineKind}
                      strokeWidth={1.5}
                      className={cn(
                        "size-3 shrink-0",
                        selected ? "text-background/80" : "text-muted-foreground",
                      )}
                    />
                    <span data-privacy="project" className="truncate">
                      {target.label}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}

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
                        showEnvironment={showEnvironmentMeta}
                        environmentMachineKind={machineKindByEnvId.get(entry.receipt.environmentId)}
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
                      showEnvironment={showEnvironmentMeta}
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

            {filteredUpdates.length > 0 ? (
              <div className="pt-2">
                <button
                  type="button"
                  aria-expanded={updatesOpen}
                  onClick={() => setUpdatesOpen((value) => !value)}
                  className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  <ChevronDownIcon
                    aria-hidden
                    strokeWidth={1.5}
                    className={cn("size-3.5 transition-transform", !updatesOpen && "-rotate-90")}
                  />
                  <span>{gt`Recent updates (${{ count: filteredUpdates.length }})`}</span>
                </button>
                {updatesOpen ? (
                  <ul className="m-0 mt-2 flex list-none flex-col divide-y divide-border/45 p-0">
                    {filteredUpdates.map((scopedGroup) => {
                      const busy = actions.busyGroupKeys.has(scopedGroup.key);
                      const canDismiss = actions.permissionsFor(
                        scopedGroup.environmentId,
                      ).canDismiss;
                      const first = scopedGroup.group.items[0];
                      const summary = first === undefined ? "" : formatBotInboxSummary(first, m);
                      return (
                        <li
                          key={scopedGroup.key}
                          className="flex items-start justify-between gap-3 py-2.5"
                        >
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
                            className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left disabled:cursor-default"
                          >
                            <span className="flex items-center gap-2">
                              <span
                                data-privacy="title"
                                className="truncate text-xs font-medium text-foreground"
                              >
                                {scopedGroup.group.targetTitle}
                              </span>
                              {showEnvironmentMeta ? (
                                <BotEnvironmentTag
                                  label={scopedGroup.environmentLabel}
                                  machineKind={machineKindByEnvId.get(scopedGroup.environmentId)}
                                  size="xs"
                                />
                              ) : null}
                            </span>
                            {summary.trim() !== "" ? (
                              <span
                                data-privacy="message"
                                className="truncate text-xs text-muted-foreground"
                              >
                                {summary}
                              </span>
                            ) : null}
                          </button>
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
                                <XIcon aria-hidden strokeWidth={1.5} className="size-3" />
                              )}
                            </Button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </section>

          <section
            aria-labelledby="bot-brief-progress-heading"
            className="flex flex-col gap-5 border-t border-border/60 pt-7"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="font-mono text-xs tabular-nums text-muted-foreground">02</span>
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
              <div className="flex flex-col gap-6">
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
                              onClick={() =>
                                void navigate({
                                  to: "/$environmentId/$threadId",
                                  params: buildThreadRouteParams(
                                    scopeThreadRef(row.environmentId, row.threadId),
                                  ),
                                })
                              }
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
                                <span className="shrink-0 text-xs text-muted-foreground">
                                  {statusLabel}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 ps-3.5 text-xs text-muted-foreground">
                                {showEnvironmentMeta ? (
                                  <BotEnvironmentTag
                                    label={row.environmentLabel}
                                    machineKind={row.environmentMachineKind}
                                    size="xs"
                                  />
                                ) : null}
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
                                      data-privacy={
                                        isSensitiveBranchName(row.branch) ? "title" : undefined
                                      }
                                      className="max-w-44 truncate"
                                    >
                                      {row.branch}
                                    </span>
                                  </span>
                                ) : null}
                                {row.pullRequests.slice(0, 2).map((pr) => (
                                  <Badge
                                    key={pr.url}
                                    variant={
                                      pr.snapshot?.state === "merged" ? "success" : "secondary"
                                    }
                                    size="sm"
                                    data-privacy="title"
                                  >
                                    {formatPullRequestPill(pr, m)}
                                  </Badge>
                                ))}
                                {timeLabel !== "" ? (
                                  <span className="ml-auto shrink-0 text-2xs tabular-nums">
                                    {timeLabel}
                                  </span>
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
                              onClick={() =>
                                void navigate({
                                  to: "/bot",
                                  search: {
                                    env: entry.environmentId,
                                    view: "ledger",
                                    workItemId: entry.item.id,
                                  },
                                })
                              }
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
                                  {showEnvironmentMeta ? (
                                    <BotEnvironmentTag
                                      label={entry.environmentLabel}
                                      machineKind={machineKindByEnvId.get(entry.environmentId)}
                                      size="xs"
                                    />
                                  ) : null}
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
                        <li
                          key={entry.key}
                          className="flex items-center justify-between gap-3 py-2.5"
                        >
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span
                              data-privacy="title"
                              className="truncate text-sm font-medium text-foreground"
                            >
                              {entry.item.title}
                            </span>
                            {showEnvironmentMeta ? (
                              <BotEnvironmentTag
                                label={entry.environmentLabel}
                                machineKind={machineKindByEnvId.get(entry.environmentId)}
                                size="xs"
                              />
                            ) : null}
                          </div>
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => handOffTodo(entry.environmentId, entry.item)}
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
            )}
          </section>

          {filteredTargets.length > 0 ? (
            <BriefBrainSection
              targets={filteredTargets}
              showEnvironmentLabel={showEnvironmentMeta}
              onOpenMemory={(envId) => setMemoryEnvironmentId(envId)}
              onOpenWatchdog={(envId) => onOpenWatchdog(envId)}
            />
          ) : null}
        </main>
      </ScrollArea>

      {dispatchTarget !== null ? (
        <footer className="shrink-0 border-t border-border/60 bg-background px-4 py-3 sm:px-6">
          <div className="mx-auto flex w-full max-w-[680px] items-center gap-2">
            {botData.targets.length > 1 ? (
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
                <Button
                  size="icon-xs"
                  variant={canSubmitHandoff ? "default" : "ghost"}
                  disabled={!canSubmitHandoff}
                  aria-label={gt`Send`}
                  onClick={submitHandoff}
                  className="shrink-0"
                >
                  <ArrowUpIcon aria-hidden strokeWidth={1.75} className="size-3.5" />
                </Button>
              </div>
            </div>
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

function BriefBrainSection({
  targets,
  showEnvironmentLabel,
  onOpenMemory,
  onOpenWatchdog,
}: {
  readonly targets: readonly BotEnvironmentOverviewEntry[];
  readonly showEnvironmentLabel: boolean;
  readonly onOpenMemory: (environmentId: EnvironmentId) => void;
  readonly onOpenWatchdog: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const isMultiMachine = targets.length > 1;
  return (
    <section
      aria-labelledby="bot-brief-brain-heading"
      className="flex flex-col gap-5 border-t border-border/60 pt-7 pb-4"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="font-mono text-xs tabular-nums text-muted-foreground">03</span>
          <h2 id="bot-brief-brain-heading" className="text-sm font-semibold text-foreground">
            {gt`Brain & autonomy boundaries`}
          </h2>
        </div>
        {isMultiMachine ? (
          <span className="text-xs text-muted-foreground">
            {gt`${plural(
              { count: targets.length },
              {
                one: part`${{ count: targets.length }} machine`,
                other: part`${{ count: targets.length }} machines`,
              },
            )}`}
          </span>
        ) : showEnvironmentLabel && targets[0] !== undefined ? (
          <BotEnvironmentTag
            label={targets[0].label}
            machineKind={targets[0].machineKind}
            size="xs"
          />
        ) : null}
      </div>

      <div className="flex flex-col gap-6">
        {targets.map((target) => (
          <BriefBrainMachinePanel
            key={target.environmentId}
            target={target}
            showMachineHeader={isMultiMachine}
            onOpenMemory={() => onOpenMemory(target.environmentId)}
            onOpenWatchdog={() => onOpenWatchdog(target.environmentId)}
          />
        ))}
      </div>
    </section>
  );
}

function BriefBrainMachinePanel({
  target,
  showMachineHeader,
  onOpenMemory,
  onOpenWatchdog,
}: {
  readonly target: BotEnvironmentOverviewEntry;
  readonly showMachineHeader: boolean;
  readonly onOpenMemory: () => void;
  readonly onOpenWatchdog: () => void;
}) {
  const gt = useGT();
  const t = useUiTranslation();
  const navigate = useNavigate();

  const brain = useBotBrainMachineState(target, MAX_MEMORY_PREVIEW);
  const canReadWechat = useAtomValue(
    serverEnvironment.mutateWechat.permissionAtom(target.environmentId),
  );
  const wechatQuery = useEnvironmentQuery(
    canReadWechat
      ? serverEnvironment.wechat({ environmentId: target.environmentId, input: {} })
      : null,
  );

  const wechatState = wechatQuery.data;
  const wechatLabel = wechatState
    ? t(wechatStatusMessages[wechatState.status])
    : canReadWechat && wechatQuery.isPending
      ? gt`Checking…`
      : gt`Manage`;

  return (
    <div
      className={cn(
        "flex flex-col",
        showMachineHeader && "rounded-xl border border-border/60 bg-muted/15 px-4 py-1",
      )}
    >
      {showMachineHeader ? (
        <div className="flex items-center justify-between gap-2 border-b border-border/50 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <BotPetIcon
              petStyle={target.effectivePetStyle}
              environmentId={target.environmentId}
              iconClassName="size-4"
            />
            <BotEnvironmentTag label={target.label} machineKind={target.machineKind} size="xs" />
          </div>
          <span className="truncate text-2xs text-muted-foreground">{target.botName}</span>
        </div>
      ) : null}

      <div className="flex flex-col divide-y divide-border/50">
        <BotAutonomyBoundaryRows
          target={target}
          canUpdateSettings={brain.canUpdateSettings}
          saving={brain.saving}
          onPatch={brain.patchSetting}
          density="editorial"
        />

        <div className="flex flex-col gap-2.5 py-3">
          <div className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-2 text-sm font-medium text-foreground">
              <BookOpenIcon
                aria-hidden
                strokeWidth={1.5}
                className="size-4 shrink-0 text-muted-foreground"
              />
              {gt`MEMORY.md`}
            </span>
            <Button size="xs" variant="ghost" onClick={onOpenMemory}>
              {gt`View & edit`}
              <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
            </Button>
          </div>
          <BotMemoryPreviewList
            loading={brain.memoryLoading}
            entries={brain.previewEntries}
            density="editorial"
          />
        </div>

        <button
          type="button"
          onClick={() => void navigate({ to: "/settings/scheduled-tasks" })}
          className="flex w-full cursor-pointer items-center justify-between gap-3 py-3 text-left transition-colors hover:text-foreground outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex items-center gap-2 text-sm font-medium text-foreground">
            <CalendarClockIcon
              aria-hidden
              strokeWidth={1.5}
              className="size-4 shrink-0 text-muted-foreground"
            />
            {gt`Scheduled tasks`}
          </span>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span className="tabular-nums">
              {brain.enabledTasksCount > 0
                ? gt`${plural(
                    { count: brain.enabledTasksCount },
                    {
                      one: part`${{ count: brain.enabledTasksCount }} active`,
                      other: part`${{ count: brain.enabledTasksCount }} active`,
                    },
                  )}`
                : gt`None active`}
            </span>
            <ChevronRightIcon aria-hidden strokeWidth={1.5} className="size-4" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => void navigate({ to: "/settings/access" })}
          className="flex w-full cursor-pointer items-center justify-between gap-3 py-3 text-left transition-colors hover:text-foreground outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex items-center gap-2 text-sm font-medium text-foreground">
            <MessageCircleIcon
              aria-hidden
              strokeWidth={1.5}
              className="size-4 shrink-0 text-muted-foreground"
            />
            {gt`WeChat & channels`}
          </span>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>{wechatLabel}</span>
            <ChevronRightIcon aria-hidden strokeWidth={1.5} className="size-4" />
          </span>
        </button>

        <button
          type="button"
          onClick={onOpenWatchdog}
          className="flex w-full cursor-pointer items-center justify-between gap-3 py-3 text-left transition-colors hover:text-foreground outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex items-center gap-2 text-sm font-medium text-foreground">
            <ActivityIcon
              aria-hidden
              strokeWidth={1.5}
              className="size-4 shrink-0 text-muted-foreground"
            />
            {gt`Watchdog diagnostics`}
          </span>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>
              {target.settings.botWatchdogSemanticInspection
                ? gt`Semantic check on`
                : gt`Basic check`}
            </span>
            <ChevronRightIcon aria-hidden strokeWidth={1.5} className="size-4" />
          </span>
        </button>
      </div>
    </div>
  );
}
