import {
  BOT_ROUTER_INBOX_KIND_LABELS,
  hasQueueDockContent,
} from "@t3tools/client-runtime/bot-inbox";
import type { ThreadId } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react";
import { ChevronUpIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { BotInboxActions } from "./useBotInboxActions";

/**
 * Manus-style one-line queue above the composer. Collapsed by default; expands into the pending
 * decisions and running lanes without taking the reader out of the conversation.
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

  const hasCircuit = items.some((item) => item.kind === "watchdog_circuit_open");
  const dotClass = items.length > 0 ? (hasCircuit ? "bg-destructive" : "bg-warning") : "bg-success";
  const parts = [
    items.length > 0
      ? gt`${plural(
          { count: items.length },
          {
            one: part`${{ count: items.length }} needing a decision`,
            other: part`${{ count: items.length }} needing a decision`,
          },
        )}`
      : null,
    lanes.length > 0
      ? gt`${plural(
          { count: lanes.length },
          {
            one: part`${{ count: lanes.length }} lane running`,
            other: part`${{ count: lanes.length }} lanes running`,
          },
        )}`
      : null,
  ].filter((value): value is string => value !== null);
  const summary = items[0]?.targetTitle ?? lanes[0]?.targetTitle ?? "";

  return (
    <div
      data-bot-queue-dock="true"
      className="mb-2 overflow-hidden rounded-xl border border-border/70 bg-background"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="flex h-9 w-full cursor-pointer items-center justify-between gap-3 px-3 text-left text-xs transition-colors hover:bg-secondary/60"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
          <span className="shrink-0 font-semibold tabular-nums text-foreground">
            {parts.join(" · ")}
          </span>
          <span data-privacy="title" className="min-w-0 truncate text-muted-foreground">
            {summary}
          </span>
        </span>
        <ChevronUpIcon
          aria-hidden
          strokeWidth={1.5}
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            expanded && "rotate-180",
          )}
        />
      </button>
      {expanded ? (
        <div className="max-h-56 overflow-y-auto border-t border-border/60 p-1.5">
          {items.map((item) => {
            const primary = inbox.resolvePrimaryAction(item);
            return (
              <div
                key={item.id}
                className="flex items-center gap-2 rounded-lg px-1.5 py-1.5 hover:bg-secondary/50"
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
          {lanes.map((lane) => (
            <div
              key={String(lane.targetThreadId)}
              className="flex items-center gap-2 rounded-lg px-1.5 py-1.5 hover:bg-secondary/50"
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
      ) : null}
    </div>
  );
}
