import { useGT } from "gt-react";
import { createPortal } from "react-dom";

import { cn } from "../../lib/utils";
import { BotPetIcon } from "./BotPetIcon";
import { useBotSupervisionDragGhost, type BotSupervisionTargetStatus } from "./botSupervisionDrag";

export function BotSupervisionDragGhost() {
  const gt = useGT();
  const ghost = useBotSupervisionDragGhost();
  if (ghost === null) return null;
  const overTarget = ghost.targetStatus !== null;
  return createPortal(
    <div
      aria-hidden="true"
      data-bot-supervision-drag-ghost="true"
      className={cn(
        "pointer-events-none fixed left-0 top-0 z-[100] flex max-w-72 items-center gap-2 rounded-lg border px-3 py-2 text-sm shadow-lg transition-colors",
        overTarget
          ? "border-primary/40 bg-popover text-foreground"
          : "border-border bg-popover text-foreground",
      )}
      style={{ transform: `translate(${ghost.x + 12}px, ${ghost.y + 12}px)` }}
    >
      <BotPetIcon icon={ghost.botIcon} status={overTarget ? "working" : "idle"} />
      <span className="truncate font-medium">{ghost.botName}</span>
      {ghost.targetStatus === "can-supervise" ? (
        <span className="shrink-0 text-xs text-muted-foreground">{gt`Supervise`}</span>
      ) : null}
    </div>,
    document.body,
  );
}

export function BotSupervisionDropOverlay(props: {
  readonly botName: string;
  readonly botIcon: Parameters<typeof BotPetIcon>[0]["icon"];
  readonly targetStatus: BotSupervisionTargetStatus | null;
}) {
  const gt = useGT();
  if (props.targetStatus === null) return null;
  const label =
    props.targetStatus === "environment-mismatch"
      ? gt`${{ name: props.botName }} belongs to another environment`
      : props.targetStatus === "already-supervised"
        ? gt`${{ name: props.botName }} is already supervising this thread`
        : props.targetStatus === "read-only"
          ? gt`This connection cannot change server settings.`
          : gt`Drop to let ${{ name: props.botName }} supervise this thread`;
  return (
    <div
      className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/[0.035]"
      data-bot-supervision-drop-overlay="true"
    >
      <div
        role="status"
        className="flex items-center gap-2 rounded-full border border-primary/25 bg-background/95 px-4 py-2.5 text-sm font-medium text-foreground shadow-lg"
      >
        <BotPetIcon
          icon={props.botIcon}
          status={
            props.targetStatus === "environment-mismatch" || props.targetStatus === "read-only"
              ? "attention"
              : "working"
          }
        />
        <span>{label}</span>
      </div>
    </div>
  );
}
