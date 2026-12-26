import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import type { ComponentProps, RefObject } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import type { TaskListPlan } from "../../session-logic";
import { ThreadDetailsCard } from "../chat/ThreadDetailsCard";
import { THREAD_DETAILS_CARD_GAP } from "../chat/threadDetailsCardLayout";
import { Popover, PopoverCreateHandle, PopoverPopup } from "../ui/popover";
import { ScrollArea } from "../ui/scroll-area";
import { resolveBotDetailsVisibility } from "./botDetailsItems";
import { BotMemoryInstructionsPanel, type BotMemoryTab } from "./BotMemoryInstructionsPanel";
import type { BotMissionPanelRuntime, BotMissionPanelTab } from "./BotMissionPanel";
import { BotWatchingPanel } from "./BotWatchingPanel";

export type BotMissionDetailsView = "mission" | "memory" | "settings";

export interface BotMissionDetailsState {
  readonly runtime: BotMissionPanelRuntime;
  readonly view: BotMissionDetailsView;
  readonly missionTab: BotMissionPanelTab;
  readonly memoryTab: BotMemoryTab;
  readonly onViewChange: (view: BotMissionDetailsView) => void;
  readonly onMissionTabChange: (tab: BotMissionPanelTab) => void;
  readonly onMemoryTabChange: (tab: BotMemoryTab) => void;
  readonly onOpenWatchdog?: (() => void) | undefined;
}

function BotMissionDetailsBody({
  environmentId,
  details,
  onHandoffStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly details: BotMissionDetailsState;
  readonly onHandoffStarted?: (() => void) | undefined;
}) {
  const visible = useClientSettings(resolveBotDetailsVisibility);
  const showMemory = visible.memory;
  const showInstructions = visible.instructions;
  const showMemoryEntry = showMemory || showInstructions;

  if (details.view === "memory" && showMemoryEntry) {
    return (
      <BotMemoryInstructionsPanel
        environmentId={environmentId}
        activeTab={details.memoryTab}
        onTabChange={details.onMemoryTabChange}
        onBack={() => details.onViewChange("mission")}
        showMemory={showMemory}
        showInstructions={showInstructions}
      />
    );
  }

  return (
    <BotWatchingPanel
      environmentId={environmentId}
      {...details.runtime}
      onOpenWatchdog={details.onOpenWatchdog ?? (() => {})}
      onHandoffStarted={onHandoffStarted}
    />
  );
}

interface BotMissionDetailsCardProps extends Pick<
  ComponentProps<typeof ThreadDetailsCard>,
  "anchor" | "handle"
> {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly taskList?: TaskListPlan | null | undefined;
  readonly details: BotMissionDetailsState;
  readonly onHandoffStarted?: (() => void) | undefined;
}

/** Slim `/bot` Watching rail and Memory/Instructions inspector. */
export function BotMissionDetailsCard({
  environmentId,
  threadId,
  anchor,
  handle,
  details,
  onHandoffStarted,
}: BotMissionDetailsCardProps) {
  const visible = useClientSettings(resolveBotDetailsVisibility);
  const effectiveView =
    details.view === "memory" && !visible.memory && !visible.instructions
      ? "mission"
      : details.view;

  return (
    <ThreadDetailsCard
      threadRef={{ environmentId, threadId }}
      anchor={anchor}
      handle={handle}
      contentKey={`bot-watching:${effectiveView}:${details.memoryTab}`}
    >
      {() => (
        <BotMissionDetailsBody
          environmentId={environmentId}
          details={details}
          onHandoffStarted={onHandoffStarted}
        />
      )}
    </ThreadDetailsCard>
  );
}

/** Fallback details popover on `/bot` while the Bot chat is popped out or not yet mounted. */
export function BotMissionFallbackPopover({
  environmentId,
  anchor,
  handle,
  open,
  onOpenChange,
  details,
  onHandoffStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | undefined;
  readonly taskList?: TaskListPlan | null | undefined;
  readonly anchor: RefObject<Element | null>;
  readonly handle?: ReturnType<typeof PopoverCreateHandle> | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly details: BotMissionDetailsState;
  readonly onHandoffStarted?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <Popover
      handle={handle}
      open={open}
      onOpenChange={(nextOpen, eventDetails) => {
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
          >
            <ScrollArea scrollFade className="min-h-0">
              <BotMissionDetailsBody
                environmentId={environmentId}
                details={details}
                onHandoffStarted={onHandoffStarted}
              />
            </ScrollArea>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
