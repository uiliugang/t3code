import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type BotRouterInboxItem,
  type BotRouterInboxItemKind,
  type BotRouterOverviewSnapshot,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import {
  ChevronDownIcon,
  ShieldAlertIcon,
  SquarePenIcon,
  TimerResetIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { cn } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { contextUsagePercent, formatTokenUsage, rankInboxItems } from "./botSuperAgent.logic";

const INBOX_KIND_LABELS: Readonly<Record<BotRouterInboxItemKind, string | Msg>> = {
  approval: msg`Approval`,
  user_input: msg`Question`,
  milestone_ready: msg`Milestone ready`,
  watchdog_circuit_open: msg`Circuit open`,
  watchdog_confirmation: msg`Watchdog confirmation`,
  mention: msg`Mention`,
};

const COLLAPSED_ITEM_COUNT = 4;

export function BotInboxStrip({
  environmentId,
  overview,
  onRefresh,
  onOpenLane,
  onOpenWatchdog,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: BotRouterOverviewSnapshot | null;
  readonly onRefresh: () => void;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
  readonly onOpenWatchdog: () => void;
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
  const [expanded, setExpanded] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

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
    if (!canAct || busyId !== null) return;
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
        <div className="px-4 pb-2 md:px-6">
          {items.length === 0 ? (
            <p className="py-1 text-2xs text-muted-foreground">{gt`Nothing needs your attention.`}</p>
          ) : (
            <ul className="divide-y divide-border/60 border-t border-border/60">
              {visibleItems.map((item) => {
                const busy = busyId === item.id;
                const laneThreadId = item.laneThreadId;
                return (
                  <li key={item.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
                    <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="shrink-0 text-2xs font-medium text-muted-foreground">
                        {m(INBOX_KIND_LABELS[item.kind])}
                      </span>
                      <span data-privacy="title" className="shrink-0 text-xs font-medium">
                        {item.targetTitle}
                      </span>
                      <span
                        data-privacy="title"
                        className="min-w-0 truncate text-2xs text-muted-foreground"
                      >
                        {item.summary}
                      </span>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-0.5">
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
                      {laneThreadId !== null ? (
                        <Button size="xs" variant="ghost" onClick={() => onOpenLane(laneThreadId)}>
                          {gt`Open lane`}
                        </Button>
                      ) : null}
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => openThread(item.targetThreadId)}
                      >
                        {gt`Open thread`}
                      </Button>
                      {canDismiss ? (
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
                    </div>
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
