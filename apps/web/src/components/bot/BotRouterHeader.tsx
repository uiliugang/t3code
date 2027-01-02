import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ActivityIcon,
  BookOpenIcon,
  EllipsisIcon,
  LayersIcon,
  PanelRightIcon,
  SettingsIcon,
} from "lucide-react";
import type { RefObject } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { BotPetIcon } from "./BotPetIcon";
import type { BotPetVisualState } from "./botPetState";
import { BOT_TOPBAR_ROW_CLASS } from "./botTopbar";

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

export function BotViewModeToggle({
  activeView,
  onOpenBrief,
  onOpenChat,
  chatDisabled = false,
}: {
  readonly activeView: "brief" | "chat";
  readonly onOpenBrief?: (() => void) | undefined;
  readonly onOpenChat?: (() => void) | undefined;
  readonly chatDisabled?: boolean | undefined;
}) {
  const gt = useGT();
  const isBrief = activeView === "brief";

  return (
    <div
      role="group"
      aria-label={gt`Bot view mode`}
      className="inline-flex h-7 shrink-0 items-center rounded-lg bg-muted/65 p-0.5 [-webkit-app-region:no-drag]"
    >
      <button
        type="button"
        aria-current={isBrief ? "page" : undefined}
        onClick={isBrief ? undefined : onOpenBrief}
        className={cn(
          "inline-flex h-6 items-center rounded-md px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isBrief
            ? "cursor-default bg-background text-foreground shadow-2xs"
            : "cursor-pointer text-muted-foreground hover:text-foreground",
        )}
      >
        {gt`Brief`}
      </button>
      <button
        type="button"
        aria-current={!isBrief ? "page" : undefined}
        disabled={isBrief && chatDisabled}
        onClick={!isBrief ? undefined : onOpenChat}
        className={cn(
          "inline-flex h-6 items-center rounded-md px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
          !isBrief
            ? "cursor-default bg-background text-foreground shadow-2xs"
            : "cursor-pointer text-muted-foreground hover:text-foreground",
        )}
      >
        {gt`Chat`}
      </button>
    </div>
  );
}

export function BotRouterOverflowMenu({
  environmentId,
  onOpenMemory,
  onOpenLedger,
  onOpenWatchdog,
  triggerVariant = "router",
}: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly onOpenMemory?: (() => void) | undefined;
  readonly onOpenLedger?: (() => void) | undefined;
  readonly onOpenWatchdog: () => void;
  readonly triggerVariant?: "router" | "brief" | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const settingsSearch = environmentId !== undefined ? { machine: environmentId } : undefined;

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-bot-overflow-trigger={triggerVariant === "router" ? "" : undefined}
            data-bot-brief-overflow={triggerVariant === "brief" ? "" : undefined}
            className="shrink-0 [-webkit-app-region:no-drag]"
            aria-label={gt`More Bot options`}
          />
        }
      >
        <EllipsisIcon className="size-4" aria-hidden strokeWidth={1.5} />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem
          onClick={() => {
            if (onOpenMemory !== undefined) {
              onOpenMemory();
              return;
            }
            void navigate({
              to: "/settings/bot",
              hash: "bot-memory",
              ...(settingsSearch !== undefined ? { search: settingsSearch } : {}),
            });
          }}
        >
          <BookOpenIcon aria-hidden strokeWidth={1.5} />
          {gt`Memory & instructions`}
        </MenuItem>
        {onOpenLedger !== undefined ? (
          <MenuItem onClick={onOpenLedger}>
            <LayersIcon aria-hidden strokeWidth={1.5} />
            {gt`Delivery ledger`}
          </MenuItem>
        ) : null}
        <MenuItem onClick={onOpenWatchdog}>
          <ActivityIcon aria-hidden strokeWidth={1.5} />
          {gt`Watchdog diagnostics`}
        </MenuItem>
        <MenuSeparator />
        <MenuItem
          onClick={() =>
            void navigate({
              to: "/settings/bot",
              ...(settingsSearch !== undefined ? { search: settingsSearch } : {}),
            })
          }
        >
          <SettingsIcon aria-hidden strokeWidth={1.5} />
          {gt`Bot settings`}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** The Router's own single-row header while ChatView is loading, failed, or popped out. */
export function BotRouterFallbackHeader({
  environmentId,
  botName,
  visualState,
  addon,
  trailing,
  headerRef,
}: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly botName: string;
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
          <BotPetIcon environmentId={environmentId} visualState={visualState} />
          <h2 className="sr-only min-w-0 truncate text-sm font-semibold text-foreground @[480px]/chat-header:not-sr-only">
            {botName}
          </h2>
          {addon}
        </div>
        {trailing}
      </div>
    </header>
  );
}
