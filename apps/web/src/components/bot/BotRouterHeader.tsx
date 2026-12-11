import type {
  BotRouterOverviewSnapshot,
  BotSupervisionLaneSummary,
  ThreadId,
} from "@t3tools/contracts";
import { useGT, plural, part } from "gt-react";
import {
  ClipboardListIcon,
  MoreHorizontalIcon,
  ShieldAlertIcon,
  SlidersHorizontalIcon,
  SquarePenIcon,
} from "lucide-react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { BotPetIcon } from "./BotPetIcon";
import { contextUsagePercent, formatTokenUsage } from "./botSuperAgent.logic";
import { BOT_TOPBAR_ROW_CLASS } from "./botTopbar";

function laneDotClass(lane: BotSupervisionLaneSummary): string {
  return lane.laneStatus === "failed" ? "bg-destructive" : "bg-success";
}

function ActiveLanesPill({
  lanes,
  onOpenLane,
}: {
  readonly lanes: ReadonlyArray<BotSupervisionLaneSummary>;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}) {
  const gt = useGT();
  if (lanes.length === 0) return null;
  const label = gt`${plural(
    { count: lanes.length },
    {
      one: part`${{ count: lanes.length }} active task`,
      other: part`${{ count: lanes.length }} active tasks`,
    },
  )}`;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="xs-pill"
            variant="secondary"
            className="shrink-0 [-webkit-app-region:no-drag]"
            aria-label={label}
          />
        }
      >
        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
        <span className="max-sm:hidden">{label}</span>
        <span className="hidden tabular-nums max-sm:inline">{lanes.length}</span>
      </MenuTrigger>
      <MenuPopup align="start" width="content">
        {lanes.map((lane) => (
          <MenuItem key={String(lane.targetThreadId)} onClick={() => onOpenLane(lane.laneThreadId)}>
            <span
              aria-hidden
              className={cn("size-1.5 shrink-0 rounded-full", laneDotClass(lane))}
            />
            <span data-privacy="title" className="min-w-0 truncate">
              {lane.targetTitle}
            </span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

export function BotRouterHeaderAddon({
  lanes,
  environmentSelector,
  onOpenLane,
}: {
  readonly lanes: ReadonlyArray<BotSupervisionLaneSummary>;
  readonly environmentSelector: React.ReactNode;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <ActiveLanesPill lanes={lanes} onOpenLane={onOpenLane} />
      {environmentSelector}
    </span>
  );
}

export function BotRouterHeaderTrailing({
  overview,
  itemsCount,
  openCircuits,
  attentionCount,
  onOpenLedger,
  onOpenWatchdog,
  onOpenLanes,
  onOpenLane,
  onNewTask,
  onOpenSettings,
}: {
  readonly overview: BotRouterOverviewSnapshot | null;
  readonly itemsCount: number;
  readonly openCircuits: number;
  readonly attentionCount: number;
  readonly onOpenLedger: () => void;
  readonly onOpenWatchdog: () => void;
  readonly onOpenLanes: () => void;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
  readonly onNewTask: () => void;
  readonly onOpenSettings: () => void;
}) {
  const gt = useGT();
  const usagePercent = contextUsagePercent(
    overview?.routerContextTokens ?? null,
    overview?.routerContextWindowTokens ?? null,
  );
  const lanes = overview?.lanes ?? [];
  return (
    <span className="flex min-w-0 shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
      <Button
        type="button"
        size="xs"
        variant="ghost"
        aria-label={gt`Delivery ledger`}
        onClick={onOpenLedger}
      >
        <ClipboardListIcon aria-hidden strokeWidth={1.5} />
        <span className="max-sm:hidden">{gt`Delivery ledger`}</span>
        <span className="hidden max-sm:inline">{gt`Ledger`}</span>
      </Button>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        aria-label={gt`Watchdog`}
        onClick={onOpenWatchdog}
      >
        <ShieldAlertIcon aria-hidden strokeWidth={1.5} />
        <span className="max-sm:hidden">{gt`Watchdog`}</span>
        {openCircuits > 0 ? (
          <span className="rounded-full bg-destructive/12 px-1.5 text-2xs font-medium tabular-nums text-destructive-foreground">
            {openCircuits}
          </span>
        ) : attentionCount > 0 ? (
          <span className="text-2xs font-medium tabular-nums text-warning-foreground">
            {attentionCount}
          </span>
        ) : null}
      </Button>
      <Menu>
        <MenuTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt`More Bot actions`}
            />
          }
        >
          <MoreHorizontalIcon aria-hidden strokeWidth={1.5} />
        </MenuTrigger>
        <MenuPopup align="end" width="content">
          <MenuGroup>
            <div className="flex flex-col gap-1.5 px-2 py-1.5 text-xs">
              <div className="flex items-center justify-between gap-4">
                <span className="text-muted-foreground">{gt`Router context`}</span>
                <span className="tabular-nums text-foreground">
                  {formatTokenUsage(
                    overview?.routerContextTokens ?? null,
                    overview?.routerContextWindowTokens ?? null,
                  )}
                </span>
              </div>
              <span className="relative block h-0.5 w-full overflow-hidden rounded-full bg-foreground/10">
                <span
                  className="absolute inset-y-0 left-0 rounded-full bg-foreground/45"
                  style={{ width: `${usagePercent}%` }}
                />
              </span>
              <div className="flex items-center justify-between gap-4 text-muted-foreground">
                <span>{gt`Bypassed events`}</span>
                <span className="tabular-nums text-foreground">
                  {overview?.totalBypassedEventCount ?? 0}
                </span>
              </div>
              <div className="flex items-center justify-between gap-4 text-muted-foreground">
                <span>{gt`Needs a person`}</span>
                <span className="tabular-nums text-foreground">{itemsCount}</span>
              </div>
            </div>
          </MenuGroup>
          <MenuSeparator />
          <MenuItem onClick={onNewTask}>
            <SquarePenIcon aria-hidden strokeWidth={1.5} />
            {gt`New task`}
          </MenuItem>
          <MenuItem onClick={onOpenLanes}>
            <ShieldAlertIcon aria-hidden strokeWidth={1.5} />
            {gt`Supervision lanes`}
            <MenuItemDetail>{lanes.length}</MenuItemDetail>
          </MenuItem>
          {lanes.slice(0, 3).map((lane) => (
            <MenuItem
              key={String(lane.targetThreadId)}
              onClick={() => onOpenLane(lane.laneThreadId)}
            >
              <span
                aria-hidden
                className={cn("size-1.5 shrink-0 rounded-full", laneDotClass(lane))}
              />
              <span data-privacy="title" className="min-w-0 truncate">
                {lane.targetTitle}
              </span>
            </MenuItem>
          ))}
          <MenuSeparator />
          <MenuItem onClick={onOpenSettings}>
            <SlidersHorizontalIcon aria-hidden strokeWidth={1.5} />
            {gt`Bot settings`}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </span>
  );
}

/** The Router's own single-row header while ChatView is loading, failed, or popped out. */
export function BotRouterFallbackHeader({
  botName,
  botIcon,
  addon,
  trailing,
}: {
  readonly botName: string;
  readonly botIcon: Parameters<typeof BotPetIcon>[0]["icon"];
  readonly addon: React.ReactNode;
  readonly trailing: React.ReactNode;
}) {
  return (
    <header data-chat-header className={cn(BOT_TOPBAR_ROW_CLASS, "relative")}>
      <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <BotPetIcon icon={botIcon} />
          <h2 className="min-w-0 shrink-0 truncate text-sm font-semibold text-foreground">
            {botName}
          </h2>
          {addon}
        </div>
        {trailing}
      </div>
    </header>
  );
}
