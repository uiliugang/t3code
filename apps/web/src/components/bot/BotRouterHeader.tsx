import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import {
  ActivityIcon,
  BookOpenIcon,
  CalendarClockIcon,
  CatIcon,
  EllipsisIcon,
  MessageCircleIcon,
  PanelRightIcon,
  SettingsIcon,
} from "lucide-react";
import type { RefObject } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BotPetIcon } from "./BotPetIcon";
import { setBotPetAppearance, useBotPetAppearance, type BotPetVisualState } from "./botPetState";
import { BOT_TOPBAR_ROW_CLASS } from "./botTopbar";

function StatusPill({
  pendingCount,
  runningCount,
  supervisedCount,
  failedCount = 0,
  attentionCount = 0,
  hasDanger,
  onOpenMissionPanel,
}: {
  readonly pendingCount: number;
  readonly runningCount: number;
  readonly supervisedCount: number;
  readonly failedCount?: number;
  readonly attentionCount?: number;
  readonly hasDanger: boolean;
  readonly onOpenMissionPanel: (tab: "queue" | "fleet") => void;
}) {
  const gt = useGT();
  const danger = hasDanger || failedCount > 0;
  const hasQueueDecisions = pendingCount > 0;
  const effectiveAttentionCount = Math.max(pendingCount, attentionCount);
  const needsAttention = effectiveAttentionCount > 0;
  const dotClass = danger
    ? "bg-destructive"
    : needsAttention
      ? "bg-warning"
      : runningCount > 0
        ? "bg-info"
        : supervisedCount > 0
          ? "bg-success"
          : "hidden max-sm:inline-block @max-[520px]/chat-header:inline-block bg-muted-foreground/40";
  const label = needsAttention
    ? gt`${{ running: runningCount }} active · ${{ pending: effectiveAttentionCount }} needs your call`
    : danger
      ? failedCount > 0
        ? runningCount > 0
          ? gt`${{ running: runningCount }} active · ${{ failed: failedCount }} failed`
          : gt`${plural(
              { count: failedCount },
              {
                one: part`${{ count: failedCount }} task failed`,
                other: part`${{ count: failedCount }} tasks failed`,
              },
            )}`
        : runningCount > 0
          ? gt`${{ running: runningCount }} active · Error`
          : gt`Supervision error`
      : runningCount > 0
        ? gt`${{ active: runningCount }} active`
        : supervisedCount > 0
          ? gt`${{ total: supervisedCount }} supervised · All clear`
          : gt`Standing by`;
  const tooltip =
    danger && needsAttention
      ? failedCount > 0
        ? gt`${{ pending: effectiveAttentionCount }} waiting for your call · ${{ failed: failedCount }} failed · Click to inspect`
        : gt`${{ pending: effectiveAttentionCount }} waiting for your call · Supervision error · Click to inspect`
      : danger
        ? failedCount > 0
          ? gt`${plural(
              { count: failedCount },
              {
                one: part`${{ count: failedCount }} supervised task failed`,
                other: part`${{ count: failedCount }} supervised tasks failed`,
              },
            )} · Click to inspect`
          : gt`Supervision error detected · Click to inspect`
        : needsAttention
          ? gt`${plural(
              { count: effectiveAttentionCount },
              {
                one: part`${{ count: effectiveAttentionCount }} item needs your call`,
                other: part`${{ count: effectiveAttentionCount }} items need your call`,
              },
            )} · Click to inspect`
          : runningCount > 0
            ? gt`${plural(
                { count: runningCount },
                {
                  one: part`${{ count: runningCount }} supervised task running`,
                  other: part`${{ count: runningCount }} supervised tasks running`,
                },
              )} · Click to inspect`
            : supervisedCount > 0
              ? gt`Supervising ${plural(
                  { count: supervisedCount },
                  {
                    one: part`${{ count: supervisedCount }} task`,
                    other: part`${{ count: supervisedCount }} tasks`,
                  },
                )} · All clear`
              : gt`No supervised tasks yet · Click to open mission panel`;
  const narrowCount = needsAttention
    ? effectiveAttentionCount
    : danger
      ? failedCount
      : runningCount;
  return (
    <SharedTooltipTrigger
      side="bottom"
      label={tooltip}
      render={
        <Button
          type="button"
          size="xs-pill"
          variant="secondary"
          data-bot-details-trigger
          className="shrink-0 [-webkit-app-region:no-drag]"
          aria-label={label}
          onClick={() => onOpenMissionPanel(hasQueueDecisions ? "queue" : "fleet")}
        />
      }
    >
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
      <span className="max-sm:hidden @max-[520px]/chat-header:hidden">{label}</span>
      {narrowCount > 0 ? (
        <span className="hidden tabular-nums max-sm:inline @max-[520px]/chat-header:inline">
          {narrowCount}
        </span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

export function BotRouterHeaderAddon({
  pendingCount,
  runningCount,
  supervisedCount,
  failedCount = 0,
  attentionCount = 0,
  hasDanger = false,
  environmentSelector,
  onOpenMissionPanel,
}: {
  readonly pendingCount: number;
  readonly runningCount: number;
  readonly supervisedCount: number;
  readonly failedCount?: number;
  readonly attentionCount?: number;
  readonly hasDanger?: boolean;
  readonly environmentSelector: React.ReactNode;
  readonly onOpenMissionPanel: (tab: "queue" | "fleet") => void;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      {environmentSelector}
      <StatusPill
        pendingCount={pendingCount}
        runningCount={runningCount}
        supervisedCount={supervisedCount}
        failedCount={failedCount}
        attentionCount={attentionCount}
        hasDanger={hasDanger}
        onOpenMissionPanel={onOpenMissionPanel}
      />
    </span>
  );
}

export function BotRouterHeaderTrailing({
  missionPanelOpen = true,
  pendingCount = 0,
  hasDanger = false,
  onToggleMissionPanel,
}: {
  readonly missionPanelOpen?: boolean | undefined;
  readonly pendingCount?: number | undefined;
  readonly hasDanger?: boolean | undefined;
  readonly onToggleMissionPanel?: (() => void) | undefined;
}) {
  const gt = useGT();
  const collapsedCount = !missionPanelOpen ? pendingCount : 0;
  return (
    <span className="flex min-w-0 shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
      {onToggleMissionPanel === undefined ? null : (
        <Button
          type="button"
          variant={missionPanelOpen ? "secondary" : "ghost"}
          size="icon-sm"
          aria-pressed={missionPanelOpen}
          aria-expanded={missionPanelOpen}
          data-bot-details-trigger
          className="relative shrink-0 [-webkit-app-region:no-drag]"
          aria-label={gt`Toggle mission panel`}
          onClick={onToggleMissionPanel}
        >
          <PanelRightIcon className="size-4" aria-hidden strokeWidth={1.5} />
          {collapsedCount > 0 ? (
            <span
              aria-hidden
              className={cn(
                "pointer-events-none absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-1 text-3xs leading-none font-semibold tabular-nums ring-1 ring-background",
                hasDanger
                  ? "bg-destructive text-destructive-foreground"
                  : "bg-warning text-background",
              )}
            >
              {collapsedCount > 99 ? "99+" : collapsedCount}
            </span>
          ) : !missionPanelOpen && hasDanger ? (
            <span
              aria-hidden
              className="pointer-events-none absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-destructive ring-1 ring-background"
            />
          ) : null}
        </Button>
      )}
    </span>
  );
}

export function BotRouterOverflowMenu({
  onOpenMemory,
  onOpenWatchdog,
}: {
  readonly onOpenMemory: () => void;
  readonly onOpenWatchdog: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const petAppearance = useBotPetAppearance();

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-bot-overflow-trigger
            className="shrink-0 [-webkit-app-region:no-drag]"
            aria-label={gt`More Bot options`}
          />
        }
      >
        <EllipsisIcon className="size-4" aria-hidden strokeWidth={1.5} />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={onOpenMemory}>
          <BookOpenIcon aria-hidden strokeWidth={1.5} />
          {gt`Memory & instructions`}
        </MenuItem>
        <MenuItem onClick={() => void navigate({ to: "/settings/scheduled-tasks" })}>
          <CalendarClockIcon aria-hidden strokeWidth={1.5} />
          {gt`Scheduled tasks`}
        </MenuItem>
        <MenuItem onClick={() => void navigate({ to: "/settings/access" })}>
          <MessageCircleIcon aria-hidden strokeWidth={1.5} />
          {gt`WeChat & channels`}
        </MenuItem>
        <MenuItem onClick={onOpenWatchdog}>
          <ActivityIcon aria-hidden strokeWidth={1.5} />
          {gt`Watchdog diagnostics`}
        </MenuItem>
        <MenuSeparator />
        <MenuItem
          onClick={() => setBotPetAppearance(petAppearance === "pixel_cat" ? "icon" : "pixel_cat")}
        >
          <CatIcon aria-hidden strokeWidth={1.5} />
          {petAppearance === "pixel_cat" ? gt`Use linear icon` : gt`Use pixel cat`}
        </MenuItem>
        <MenuItem onClick={() => void navigate({ to: "/settings/bot" })}>
          <SettingsIcon aria-hidden strokeWidth={1.5} />
          {gt`Bot settings`}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** The Router's own single-row header while ChatView is loading, failed, or popped out. */
export function BotRouterFallbackHeader({
  botName,
  botIcon,
  visualState,
  addon,
  trailing,
  headerRef,
}: {
  readonly botName: string;
  readonly botIcon: Parameters<typeof BotPetIcon>[0]["icon"];
  readonly visualState?: BotPetVisualState | undefined;
  readonly addon: React.ReactNode;
  readonly trailing: React.ReactNode;
  readonly headerRef?: RefObject<HTMLElement | null> | undefined;
}) {
  return (
    <header
      ref={headerRef}
      data-chat-header
      className={cn(BOT_TOPBAR_ROW_CLASS, "relative @container/chat-header")}
    >
      <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2 overflow-hidden">
          <BotPetIcon icon={botIcon} visualState={visualState} usePreferredAppearance />
          <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">{botName}</h2>
          {addon}
        </div>
        {trailing}
      </div>
    </header>
  );
}
