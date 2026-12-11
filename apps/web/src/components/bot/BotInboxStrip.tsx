import { useAtomValue } from "@effect/atom-react";
import { BOT_ROUTER_INBOX_KIND_LABELS } from "@t3tools/client-runtime/bot-inbox";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type BotRouterInboxItem,
  type BotRouterOverviewSnapshot,
  type BotRouterTriageAction,
  type EnvironmentId,
  CommandId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  BanIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  ListPlusIcon,
  MessageSquareTextIcon,
  PlayIcon,
  ShieldAlertIcon,
  SquarePenIcon,
  TimerResetIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { queueBotHandoff } from "../../lib/botHandoff";
import { cn, randomUUID } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { contextUsagePercent, formatTokenUsage, rankInboxItems } from "./botSuperAgent.logic";

const COLLAPSED_ITEM_COUNT = 4;

/** A triage card may only link out to a normal web page. */
function isSafeHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function BotInboxStrip({
  environmentId,
  overview,
  onRefresh,
  onOpenLane,
  onOpenWatchdog,
  onOpenLedger,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: BotRouterOverviewSnapshot | null;
  readonly onRefresh: () => void;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
  readonly onOpenWatchdog: () => void;
  readonly onOpenLedger: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { defaultProjectRef, handleNewThread } = useHandleNewThread();
  const canAct = useAtomValue(serverEnvironment.botWatchdogAction.permissionAtom(environmentId));
  const canDismiss = useAtomValue(
    serverEnvironment.botRouterDismissInboxItem.permissionAtom(environmentId),
  );
  const runAction = useAtomCommand(serverEnvironment.botWatchdogAction, { reportFailure: false });
  const dismissItem = useAtomCommand(serverEnvironment.botRouterDismissInboxItem, {
    reportFailure: false,
  });
  const canMutateWorkItem = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "confirm_scope" }),
  );
  const canRefreshDelivery = useAtomValue(
    serverEnvironment.refreshWorkItemDelivery.permissionAtom(environmentId),
  );
  const canConfirmIssueCreate = useAtomValue(
    serverEnvironment.botRouterConfirmIssueCreate.permissionAtom(environmentId),
  );
  const mutateWorkItem = useAtomCommand(serverEnvironment.mutateWorkItem, {
    reportFailure: false,
  });
  const refreshDelivery = useAtomCommand(serverEnvironment.refreshWorkItemDelivery, {
    reportFailure: false,
  });
  const confirmIssueCreate = useAtomCommand(serverEnvironment.botRouterConfirmIssueCreate, {
    reportFailure: false,
  });
  const canActOnTriage = useAtomValue(
    serverEnvironment.botRouterActOnTriage.permissionAtom(environmentId),
  );
  const actOnTriage = useAtomCommand(serverEnvironment.botRouterActOnTriage, {
    reportFailure: false,
  });
  const [expanded, setExpanded] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  // One in-flight action per card: card A never blocks card B, while one card stays single-flight.
  const [triageBusy, setTriageBusy] = useState<Record<string, BotRouterTriageAction>>({});

  const items = overview === null ? [] : rankInboxItems(overview.inboxItems);
  const visibleItems = showAll ? items : items.slice(0, COLLAPSED_ITEM_COUNT);
  const usagePercent = contextUsagePercent(
    overview?.routerContextTokens ?? null,
    overview?.routerContextWindowTokens ?? null,
  );

  const openThread = (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };

  const performWatchdogAction = async (
    item: BotRouterInboxItem,
    action: "recover_now" | "reset_circuit",
    force = false,
  ) => {
    if (!canAct || busyId !== null || item.targetThreadId === null) return;
    setBusyId(item.id);
    const result = await runAction({
      environmentId,
      input: {
        threadId: item.targetThreadId,
        action,
        ...(force ? { force: true } : {}),
      },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Watchdog action failed`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const dismiss = async (item: BotRouterInboxItem) => {
    if (!canDismiss || busyId !== null) return;
    setBusyId(item.id);
    const result = await dismissItem({ environmentId, input: { itemId: item.id } });
    setBusyId(null);
    if (result._tag === "Success") {
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not dismiss`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const confirmScope = async (item: BotRouterInboxItem) => {
    if (!canMutateWorkItem || busyId !== null || item.delivery === undefined) return;
    setBusyId(item.id);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "confirm_scope",
        commandId: CommandId.make(randomUUID()),
        id: item.delivery.workItemId,
        expectedVersion: item.delivery.workItemVersion,
        scopeRevision: item.delivery.scopeRevision,
      },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not confirm the delivery scope`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const refreshDeliveryStatus = async (item: BotRouterInboxItem) => {
    if (!canRefreshDelivery || busyId !== null || item.delivery === undefined) return;
    setBusyId(item.id);
    const result = await refreshDelivery({
      environmentId,
      input: { id: item.delivery.workItemId },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      onRefresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not refresh delivery`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const confirmCreate = async (item: BotRouterInboxItem) => {
    if (!canConfirmIssueCreate || busyId !== null) return;
    setBusyId(item.id);
    const result = await confirmIssueCreate({ environmentId, input: { itemId: item.id } });
    setBusyId(null);
    if (result._tag === "Success") {
      onRefresh();
      if (result.value.ok === false) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not create the issue`,
            description: result.value.message ?? gt`Try again.`,
          }),
        );
        return;
      }
      const issueUrl = result.value.issueUrl;
      const message = result.value.message;
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: issueUrl === null ? gt`Issue creation started` : gt`Issue created`,
          description:
            issueUrl === null
              ? (message ?? gt`The issue creation session was started.`)
              : message !== null && message.trim() !== ""
                ? `${message}\n${issueUrl}`
                : issueUrl,
        }),
      );
      const openedThreadId = result.value.sideChatThreadId ?? result.value.threadId;
      if (openedThreadId !== null) openThread(openedThreadId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not create the issue`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const runTriageAction = async (item: BotRouterInboxItem, action: BotRouterTriageAction) => {
    if (!canActOnTriage || triageBusy[item.id] !== undefined) return;
    // One busy action per card, and every action must share its own label so the reader can see
    // which one is running.
    setTriageBusy((current) => ({ ...current, [item.id]: action }));
    const result = await actOnTriage({
      environmentId,
      input: { itemId: item.id, action },
    });
    setTriageBusy((current) => {
      const next = { ...current };
      delete next[item.id];
      return next;
    });
    if (result._tag === "Success") {
      onRefresh();
      if (result.value.ok === false) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not handle the issue proposal`,
            description: result.value.message ?? gt`Try again.`,
          }),
        );
        return;
      }
      if (action === "start_lane") {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Thread started`,
            description: result.value.message ?? gt`The thread is now supervised by the Bot.`,
          }),
        );
        const openedThreadId = result.value.threadId ?? result.value.laneThreadId;
        if (openedThreadId !== null) openThread(openedThreadId);
        return;
      }
      if (action === "clarify") {
        const prompt = result.value.clarificationPrompt;
        if (prompt !== null && prompt.trim() !== "") {
          queueBotHandoff(environmentId, prompt);
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: gt`Clarification added to the Bot prompt`,
              description: gt`Review it in the Bot thread before sending.`,
            }),
          );
        }
        return;
      }
      if (action === "add_todo") {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Added to the Todo list`,
            description: result.value.message ?? undefined,
          }),
        );
        return;
      }
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Issue ignored`,
          description: gt`It will not be proposed again.`,
        }),
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not handle the issue proposal`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const viewRequirement = (item: BotRouterInboxItem) => {
    if (item.delivery === undefined) return;
    // The Bot ledger can open the work item's detail drawer directly from the delivery record.
    void navigate({
      to: "/bot",
      search: {
        env: environmentId,
        view: "ledger",
        workItemId: item.delivery.workItemId,
        environmentId,
        provider: item.delivery.provider,
        issueProvider: item.delivery.provider,
        issueId: item.delivery.issueId,
        issueUrl: item.delivery.issueUrl,
        issueProjectId: item.delivery.projectId,
        issueScope: item.delivery.repository,
      },
    });
  };

  return (
    <div className="shrink-0 border-b border-border/60 bg-background/60">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 px-4 py-2 md:px-6">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-medium text-muted-foreground">{gt`Router context`}</span>
          <span className="tabular-nums text-foreground">
            {formatTokenUsage(
              overview?.routerContextTokens ?? null,
              overview?.routerContextWindowTokens ?? null,
            )}
          </span>
          <span className="relative block h-0.5 w-20 overflow-hidden rounded-full bg-foreground/10">
            <span
              className="absolute inset-y-0 left-0 rounded-full bg-foreground/45"
              style={{ width: `${usagePercent}%` }}
            />
          </span>
        </div>
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span>{gt`Bypassed events`}</span>
          <span className="tabular-nums text-foreground">
            {overview?.totalBypassedEventCount ?? 0}
          </span>
        </div>
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span>{gt`Needs a person`}</span>
          <span className="tabular-nums text-foreground">{items.length}</span>
        </div>
        <div className="ml-auto flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            aria-label={gt`New task`}
            onClick={() => {
              if (defaultProjectRef !== null) {
                void handleNewThread(defaultProjectRef);
                return;
              }
              void navigate({ to: "/" });
            }}
          >
            <SquarePenIcon aria-hidden strokeWidth={1.5} />
            {gt`New task`}
          </Button>
          <Button size="xs" variant="ghost" onClick={onOpenWatchdog}>
            <ShieldAlertIcon aria-hidden strokeWidth={1.5} />
            {gt`Watchdog`}
          </Button>
          <Button size="xs" variant="ghost" onClick={onOpenLedger}>
            {gt`Delivery ledger`}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={expanded ? gt`Collapse inbox` : gt`Expand inbox`}
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            <ChevronDownIcon
              aria-hidden
              strokeWidth={1.5}
              className={cn("size-3.5 transition-transform", !expanded && "-rotate-90")}
            />
          </Button>
        </div>
      </div>

      {expanded ? (
        <div className="max-sm:max-h-[42vh] max-sm:overflow-y-auto px-4 pb-2 md:px-6">
          {items.length === 0 ? (
            <p className="py-1 text-2xs text-muted-foreground">{gt`Nothing needs your attention.`}</p>
          ) : (
            <ul className="divide-y divide-border/60 border-t border-border/60">
              {visibleItems.map((item) => {
                const busy = busyId === item.id;
                const triage = item.kind === "triage_proposal" ? item.triage : undefined;
                const triageAction = triageBusy[item.id];
                const laneThreadId = item.laneThreadId;
                const targetThreadId = item.targetThreadId;
                const actions = (
                  <>
                    {item.kind === "watchdog_circuit_open" && canAct ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void performWatchdogAction(item, "reset_circuit")}
                      >
                        {busy ? (
                          <Spinner size="xs" />
                        ) : (
                          <TimerResetIcon aria-hidden strokeWidth={1.5} />
                        )}
                        {gt`Reset circuit`}
                      </Button>
                    ) : null}
                    {item.kind === "watchdog_confirmation" && canAct ? (
                      <Button
                        size="xs"
                        variant="warning-outline"
                        disabled={busy}
                        onClick={() => void performWatchdogAction(item, "recover_now", true)}
                      >
                        {busy ? <Spinner size="xs" /> : null}
                        {gt`Confirm recovery`}
                      </Button>
                    ) : null}
                    {item.kind === "delivery_attention" && item.delivery !== undefined ? (
                      <>
                        {item.delivery.canConfirmScope && canMutateWorkItem ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => void confirmScope(item)}
                          >
                            {busy ? <Spinner size="xs" /> : null}
                            {gt`Confirm scope`}
                          </Button>
                        ) : null}
                        {item.delivery.canRefreshDelivery && canRefreshDelivery ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => void refreshDeliveryStatus(item)}
                          >
                            {busy ? <Spinner size="xs" /> : null}
                            {gt`Refresh delivery`}
                          </Button>
                        ) : null}
                        <Button size="xs" variant="ghost" onClick={() => viewRequirement(item)}>
                          <ExternalLinkIcon aria-hidden strokeWidth={1.5} />
                          {gt`View requirement`}
                        </Button>
                      </>
                    ) : null}
                    {item.kind === "issue_create_confirm" && canConfirmIssueCreate ? (
                      <Button
                        size="xs"
                        variant="warning-outline"
                        disabled={busy}
                        onClick={() => void confirmCreate(item)}
                      >
                        {busy ? <Spinner size="xs" /> : null}
                        {gt`Confirm create`}
                      </Button>
                    ) : null}
                    {triage !== undefined && canActOnTriage ? (
                      <>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={triageAction !== undefined}
                          onClick={() => void runTriageAction(item, "start_lane")}
                        >
                          {triageAction === "start_lane" ? (
                            <Spinner size="xs" />
                          ) : (
                            <PlayIcon aria-hidden strokeWidth={1.5} />
                          )}
                          {gt({ context: "start a coding thread for a triaged issue" })`Start lane`}
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={triageAction !== undefined}
                          onClick={() => void runTriageAction(item, "clarify")}
                        >
                          {triageAction === "clarify" ? (
                            <Spinner size="xs" />
                          ) : (
                            <MessageSquareTextIcon aria-hidden strokeWidth={1.5} />
                          )}
                          {gt`Clarify`}
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={triageAction !== undefined}
                          onClick={() => void runTriageAction(item, "add_todo")}
                        >
                          {triageAction === "add_todo" ? (
                            <Spinner size="xs" />
                          ) : (
                            <ListPlusIcon aria-hidden strokeWidth={1.5} />
                          )}
                          {gt`Add to Todo`}
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={triageAction !== undefined}
                          onClick={() => void runTriageAction(item, "ignore")}
                        >
                          {triageAction === "ignore" ? (
                            <Spinner size="xs" />
                          ) : (
                            <BanIcon aria-hidden strokeWidth={1.5} />
                          )}
                          {gt`Ignore`}
                        </Button>
                      </>
                    ) : null}
                    {laneThreadId !== null ? (
                      <Button size="xs" variant="ghost" onClick={() => onOpenLane(laneThreadId)}>
                        {gt`Open lane`}
                      </Button>
                    ) : null}
                    {targetThreadId !== null ? (
                      <Button size="xs" variant="ghost" onClick={() => openThread(targetThreadId)}>
                        {gt`Open thread`}
                      </Button>
                    ) : null}
                    {canDismiss &&
                    item.kind !== "delivery_attention" &&
                    item.kind !== "triage_proposal" ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Dismiss`}
                        disabled={busy}
                        onClick={() => void dismiss(item)}
                      >
                        <XIcon aria-hidden strokeWidth={1.5} />
                      </Button>
                    ) : null}
                  </>
                );
                const meta = (
                  <>
                    <span className="shrink-0 text-2xs font-medium text-muted-foreground">
                      {m(BOT_ROUTER_INBOX_KIND_LABELS[item.kind])}
                    </span>
                    {item.delivery !== undefined ? (
                      <span className="shrink-0 rounded-full bg-secondary px-1.5 text-2xs text-muted-foreground">
                        {item.delivery.provider === "meituan" ? gt`ONES` : gt`GitHub`}
                      </span>
                    ) : null}
                    {triage !== undefined ? (
                      <span className="shrink-0 rounded-full bg-secondary px-1.5 text-2xs text-muted-foreground">
                        {triage.tracker === "meituan"
                          ? gt`ONES`
                          : triage.tracker === "github"
                            ? gt`GitHub`
                            : triage.tracker}
                      </span>
                    ) : null}
                    {triage !== undefined ? (
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        {triage.projectTitle}
                      </span>
                    ) : null}
                    {triage !== undefined ? (
                      isSafeHttpUrl(triage.issueUrl) ? (
                        <a
                          href={triage.issueUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex shrink-0 items-center gap-0.5 text-2xs font-medium text-foreground hover:underline"
                        >
                          {triage.displayKey}
                          <ExternalLinkIcon aria-hidden strokeWidth={1.5} className="size-3" />
                        </a>
                      ) : (
                        <span className="inline-flex shrink-0 items-center gap-0.5 text-2xs font-medium text-foreground">
                          {triage.displayKey}
                        </span>
                      )
                    ) : null}
                    <span
                      data-privacy="title"
                      className={cn(
                        "text-xs font-medium",
                        triage !== undefined
                          ? "min-w-0 basis-full break-words sm:basis-auto sm:flex-1"
                          : "min-w-0 break-words",
                      )}
                    >
                      {item.targetTitle}
                    </span>
                    {triage === undefined ? (
                      <span
                        data-privacy="title"
                        className="min-w-0 truncate text-2xs text-muted-foreground"
                      >
                        {item.summary}
                      </span>
                    ) : null}
                  </>
                );
                return (
                  <li key={item.id} className="py-1.5">
                    {triage !== undefined ? (
                      <div className="flex flex-col gap-1.5">
                        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          {meta}
                        </div>
                        <div className="grid gap-0.5 text-2xs leading-snug">
                          <div className="flex min-w-0 gap-1.5">
                            <span className="w-14 shrink-0 font-medium text-muted-foreground">
                              {gt`Problem`}
                            </span>
                            <span className="min-w-0 break-words text-foreground/90">
                              {triage.problemSummary}
                            </span>
                          </div>
                          <div className="flex min-w-0 gap-1.5">
                            <span className="w-14 shrink-0 font-medium text-muted-foreground">
                              {gt({
                                context: "triage summary label for suspected code files",
                              })`Files`}
                            </span>
                            <span className="min-w-0 break-words text-foreground/90">
                              {triage.suspectedFiles.length === 0
                                ? gt`No files inferred yet`
                                : triage.suspectedFiles.join(", ")}
                            </span>
                          </div>
                          <div className="flex min-w-0 gap-1.5">
                            <span className="w-14 shrink-0 font-medium text-muted-foreground">
                              {gt({
                                context: "triage summary label for missing information",
                              })`Missing`}
                            </span>
                            <span className="min-w-0 break-words text-foreground/90">
                              {triage.missingInfo}
                            </span>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1 pt-0.5">{actions}</div>
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-3 sm:gap-y-1">
                        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          {meta}
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-0.5 sm:justify-end">
                          {actions}
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {items.length > COLLAPSED_ITEM_COUNT ? (
            <button
              type="button"
              onClick={() => setShowAll((value) => !value)}
              className="mt-1 cursor-pointer text-2xs font-medium text-muted-foreground hover:text-foreground"
            >
              {showAll ? gt`Show fewer` : gt`Show all ${{ count: items.length }}`}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
