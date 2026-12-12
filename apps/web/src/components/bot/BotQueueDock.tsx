import {
  BOT_ROUTER_INBOX_KIND_LABELS,
  hasQueueDockContent,
} from "@t3tools/client-runtime/bot-inbox";
import type { BotRouterInboxItem, BotSupervisionLaneSummary, ThreadId } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { ComposerBanner } from "../chat/ComposerBanner";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { BotInboxActions } from "./useBotInboxActions";

function inboxPriority(item: BotRouterInboxItem): number {
  if (item.kind === "watchdog_circuit_open") return 0;
  if (item.kind === "watchdog_confirmation") return 1;
  return 2;
}

function lanePriority(lane: BotSupervisionLaneSummary): number {
  return lane.laneStatus === "failed" ? 0 : 1;
}

/**
 * One-line queue seamlessly attached to the top of the Bot composer via `ComposerBanner`.
 * Collapsed by default; expands into prioritized pending decisions and running lanes without
 * leaving the conversation.
 */
export function BotQueueDock({
  inbox,
  onFocusItem,
  onOpenLane,
}: {
  readonly inbox: BotInboxActions;
  readonly onFocusItem: (itemId: string) => void;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const items = inbox.items;
  const lanes = inbox.lanes;
  if (!hasQueueDockContent({ items: items.length, lanes: lanes.length })) return null;

  const sortedItems = [...items].toSorted((a, b) => inboxPriority(a) - inboxPriority(b));
  const sortedLanes = [...lanes].toSorted((a, b) => lanePriority(a) - lanePriority(b));

  const hasCircuit = sortedItems.some((item) => item.kind === "watchdog_circuit_open");
  const bannerVariant = sortedItems.length > 0 ? (hasCircuit ? "error" : "warning") : "default";
  const dotClass =
    sortedItems.length > 0
      ? hasCircuit
        ? "text-destructive"
        : "text-warning"
      : sortedLanes.some((lane) => lane.laneStatus === "failed")
        ? "text-destructive"
        : "text-success";

  const parts = [
    sortedItems.length > 0
      ? gt`${plural(
          { count: sortedItems.length },
          {
            one: part`${{ count: sortedItems.length }} needing a decision`,
            other: part`${{ count: sortedItems.length }} needing a decision`,
          },
        )}`
      : null,
    sortedLanes.length > 0
      ? gt`${plural(
          { count: sortedLanes.length },
          {
            one: part`${{ count: sortedLanes.length }} lane running`,
            other: part`${{ count: sortedLanes.length }} lanes running`,
          },
        )}`
      : null,
  ].filter((value): value is string => value !== null);
  const summary = sortedItems[0]?.targetTitle ?? sortedLanes[0]?.targetTitle ?? "";
  const showSectionHeaders = sortedItems.length > 0 && sortedLanes.length > 0;

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root data-bot-queue-dock="true" variant={bannerVariant} density="comfortable">
        <ComposerBanner.Row
          render={<button type="button" />}
          aria-expanded={expanded}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => setExpanded((value) => !value)}
        >
          <ComposerBanner.Icon>
            <ComposerBanner.Dot className={dotClass} />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="shrink-0 font-semibold tabular-nums text-foreground">
              {parts.join(" · ")}
            </span>
            {summary !== "" ? (
              <>
                <ComposerBanner.Separator />
                <span data-privacy="title" className="min-w-0 truncate text-muted-foreground">
                  {summary}
                </span>
              </>
            ) : null}
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <ComposerBanner.ToggleIcon expanded={expanded} />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        {expanded ? (
          <ComposerBanner.Scroll className="mt-1 max-h-[min(16rem,36dvh)] border-t border-border/50 pt-1">
            <div className="flex flex-col gap-0.5 px-1 pb-0.5">
              {showSectionHeaders ? (
                <div className="px-1.5 pt-1 pb-0.5 text-2xs font-medium text-muted-foreground">
                  {gt`Needs decision`}
                </div>
              ) : null}
              {sortedItems.map((item) => {
                const primary = inbox.resolvePrimaryAction(item);
                return (
                  <div
                    key={item.id}
                    className="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-foreground/5"
                  >
                    <span className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                      {m(BOT_ROUTER_INBOX_KIND_LABELS[item.kind])}
                    </span>
                    <button
                      type="button"
                      data-privacy="title"
                      onClick={() => {
                        setExpanded(false);
                        onFocusItem(item.id);
                      }}
                      className="min-w-0 flex-1 cursor-pointer truncate text-left text-xs text-foreground"
                    >
                      {item.targetTitle}
                    </button>
                    {primary !== null ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={primary.disabled}
                        onClick={primary.run}
                      >
                        {primary.busy ? <Spinner size="xs" /> : null}
                        {primary.label}
                      </Button>
                    ) : null}
                  </div>
                );
              })}
              {showSectionHeaders ? (
                <div className="px-1.5 pt-1.5 pb-0.5 text-2xs font-medium text-muted-foreground">
                  {gt`Running tasks`}
                </div>
              ) : null}
              {sortedLanes.map((lane) => (
                <div
                  key={String(lane.targetThreadId)}
                  className="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-foreground/5"
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      lane.laneStatus === "failed" ? "bg-destructive" : "bg-success",
                    )}
                  />
                  <span
                    data-privacy="title"
                    className="min-w-0 flex-1 truncate text-xs text-foreground"
                  >
                    {lane.targetTitle}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setExpanded(false);
                      onOpenLane(lane.laneThreadId);
                    }}
                  >
                    {gt({ context: "verb, open a supervision lane" })`View`}
                  </Button>
                </div>
              ))}
            </div>
          </ComposerBanner.Scroll>
        ) : null}
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
