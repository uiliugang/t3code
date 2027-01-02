import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState, type ComponentProps, type RefObject } from "react";

import type { TaskListPlan } from "../../session-logic";
import { ThreadDetailsCard } from "../chat/ThreadDetailsCard";
import { THREAD_DETAILS_CARD_GAP } from "../chat/threadDetailsCardLayout";
import { Popover, PopoverCreateHandle, PopoverPopup } from "../ui/popover";
import { ScrollArea } from "../ui/scroll-area";
import {
  BotDetailsContextMenu,
  BotDetailsPanel,
  BotDetailsPanelBody,
  shouldOpenBotDetailsContextMenu,
} from "./BotDetailsPanel";
import type { BotPanelBackgroundWork } from "./BotBackgroundWorkCard";
import type { BotWatchingRuntime } from "./BotWatchingPanel";

export interface BotMissionDetailsState {
  readonly runtime: BotWatchingRuntime;
  readonly onOpenWatchdog?: (() => void) | undefined;
}

interface BotMissionDetailsCardProps extends Pick<
  ComponentProps<typeof ThreadDetailsCard>,
  "anchor" | "handle"
> {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly details: BotMissionDetailsState;
  readonly taskList?: TaskListPlan | null | undefined;
  readonly backgroundWork?: BotPanelBackgroundWork | null | undefined;
  readonly contextWindow?: ContextWindowSnapshot | null | undefined;
  readonly onHandoffStarted?: (() => void) | undefined;
}

/** Unified `/bot` chat details card driven by `botDetailsItems` and `botDetailsOrder`. */
export function BotMissionDetailsCard({
  environmentId,
  threadId,
  anchor,
  handle,
  details,
  taskList = null,
  backgroundWork = null,
  contextWindow = null,
  onHandoffStarted,
}: BotMissionDetailsCardProps) {
  return (
    <BotDetailsPanel
      environmentId={environmentId}
      threadId={threadId}
      anchor={anchor}
      handle={handle}
      taskList={taskList}
      backgroundWork={backgroundWork}
      contextWindow={contextWindow}
      runtime={details.runtime}
      onOpenWatchdog={details.onOpenWatchdog}
      onHandoffStarted={onHandoffStarted}
    />
  );
}

/** Fallback details popover on `/bot` while the Bot chat is popped out or not yet mounted. */
export function BotMissionFallbackPopover({
  environmentId,
  threadId = null,
  anchor,
  handle,
  open,
  onOpenChange,
  details,
  onHandoffStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | null | undefined;
  readonly anchor: RefObject<Element | null>;
  readonly handle?: ReturnType<typeof PopoverCreateHandle> | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly details: BotMissionDetailsState;
  readonly onHandoffStarted?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);

  return (
    <Popover
      handle={handle}
      open={open}
      onOpenChange={(nextOpen, eventDetails) => {
        if (
          !nextOpen &&
          eventDetails.reason === "escape-key" &&
          eventDetails.event.target instanceof Element &&
          eventDetails.event.target.closest(
            "[aria-roledescription='sortable'][aria-pressed='true']",
          )
        ) {
          eventDetails.cancel();
          eventDetails.allowPropagation();
          return;
        }
        const target =
          eventDetails.reason === "focus-out"
            ? (eventDetails.event as FocusEvent).relatedTarget
            : eventDetails.reason === "outside-press"
              ? eventDetails.event.target
              : null;
        if (
          !nextOpen &&
          target instanceof Element &&
          target.closest("[data-bot-details-trigger]")
        ) {
          eventDetails.cancel();
          return;
        }
        onOpenChange(nextOpen);
      }}
    >
      <PopoverPopup
        role="dialog"
        aria-label={gt`Thread details`}
        anchor={anchor}
        align="end"
        alignOffset={THREAD_DETAILS_CARD_GAP - 8}
        collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}
        side="bottom"
        variant="panel"
        padding="none"
      >
        <div data-thread-details-panel="popover">
          {/* Avoid contain-paint and backdrop-filter here so nested glass menus cannot wipe this card in Chromium. */}
          <div
            className="grid max-h-[min(calc(100dvh-6.5rem),calc(var(--available-height,100dvh)-1rem))] grid-rows-[minmax(0,1fr)] overflow-hidden rounded-2xl border border-border/80 bg-popover/96 text-popover-foreground shadow-lg shadow-black/20 dark:shadow-xl dark:shadow-black/55"
            data-thread-details-card
            onContextMenu={(event) => {
              if (!shouldOpenBotDetailsContextMenu(event)) return;
              event.preventDefault();
              setMenuPosition({ x: event.clientX, y: event.clientY });
            }}
          >
            <ScrollArea className="min-h-0">
              <div className="min-w-0 overflow-x-clip will-change-transform">
                <BotDetailsPanelBody
                  environmentId={environmentId}
                  threadId={threadId}
                  density="full"
                  runtime={details.runtime}
                  onOpenWatchdog={details.onOpenWatchdog}
                  onHandoffStarted={onHandoffStarted}
                  onOpenCustomizeMenu={setMenuPosition}
                />
              </div>
            </ScrollArea>
          </div>
          <BotDetailsContextMenu
            menuPosition={menuPosition}
            onClose={() => setMenuPosition(null)}
          />
        </div>
      </PopoverPopup>
    </Popover>
  );
}
