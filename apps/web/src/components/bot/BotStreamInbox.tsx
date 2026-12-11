import { BOT_ROUTER_INBOX_KIND_LABELS } from "@t3tools/client-runtime/bot-inbox";
import { type BotRouterInboxItem, type ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, ExternalLinkIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { BotInboxActions, BotSettledReceipt } from "./useBotInboxActions";

/** A triage card may only link out to a normal web page. */
function isSafeHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const CARD_ACCENT: Readonly<Record<BotRouterInboxItem["kind"], string>> = {
  watchdog_circuit_open: "border-l-destructive",
  watchdog_confirmation: "border-l-warning",
  triage_proposal: "border-l-primary",
  delivery_attention: "border-l-primary",
  issue_create_confirm: "border-l-primary",
  approval: "border-l-border",
  user_input: "border-l-border",
  milestone_ready: "border-l-border",
  mention: "border-l-border",
};

function TrackerPill(props: { readonly tracker: string }) {
  const gt = useGT();
  const label =
    props.tracker === "meituan"
      ? gt`ONES`
      : props.tracker === "github"
        ? gt`GitHub`
        : props.tracker;
  return (
    <span className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
      {label}
    </span>
  );
}

function InboxCard({
  item,
  inbox,
  highlighted,
  onOpenLane,
}: {
  readonly item: BotRouterInboxItem;
  readonly inbox: BotInboxActions;
  readonly highlighted: boolean;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const triage = item.kind === "triage_proposal" ? item.triage : undefined;
  const delivery = item.delivery;
  const activeAction = inbox.busyByItemId[item.id];
  const anyBusy = activeAction !== undefined;
  const primary = inbox.resolvePrimaryAction(item);
  const laneThreadId = item.laneThreadId;
  const targetThreadId = item.targetThreadId;
  const laneExists = laneThreadId !== null && inbox.existingLaneIds.has(String(laneThreadId));
  // Escalated approvals and questions carry a lane id even before the lane exists. Keep their
  // target thread reachable so answering never depends on starting a supervision lane first.
  const showOpenThread =
    item.kind !== "triage_proposal" &&
    item.kind !== "delivery_attention" &&
    targetThreadId !== null;
  const showOpenLane = item.kind !== "delivery_attention" && laneExists;
  const dismissButton =
    inbox.permissions.canDismiss &&
    item.kind !== "delivery_attention" &&
    item.kind !== "triage_proposal" ? (
      <Button
        size="xs"
        variant="ghost-muted"
        disabled={anyBusy}
        onClick={() => void inbox.dismiss(item)}
      >
        {gt`Dismiss`}
      </Button>
    ) : null;

  return (
    <article
      data-bot-inbox-card-id={item.id}
      className={cn(
        "flex flex-col gap-2 border-l-2 py-1 pl-4",
        CARD_ACCENT[item.kind],
        highlighted && "rounded-r-lg bg-secondary/50",
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {triage !== undefined ? (
          <TrackerPill tracker={triage.tracker} />
        ) : delivery !== undefined ? (
          <TrackerPill tracker={delivery.provider} />
        ) : null}
        <span className="shrink-0 text-2xs font-medium text-muted-foreground">
          {m(BOT_ROUTER_INBOX_KIND_LABELS[item.kind])}
        </span>
        {triage !== undefined ? (
          <span data-privacy="project" className="min-w-0 truncate text-2xs text-muted-foreground">
            {triage.projectTitle}
          </span>
        ) : null}
        {triage !== undefined ? (
          isSafeHttpUrl(triage.issueUrl) ? (
            <a
              href={triage.issueUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex shrink-0 items-center gap-0.5 font-mono text-xs font-medium text-foreground hover:underline"
            >
              {triage.displayKey}
              <ExternalLinkIcon aria-hidden strokeWidth={1.5} className="size-3" />
            </a>
          ) : (
            <span className="inline-flex shrink-0 font-mono text-xs font-medium text-foreground">
              {triage.displayKey}
            </span>
          )
        ) : null}
        {delivery !== undefined ? (
          <span className="inline-flex shrink-0 font-mono text-xs text-muted-foreground">
            #{delivery.issueId}
          </span>
        ) : null}
        {delivery !== undefined ? (
          <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
            {gt`PR`} {delivery.mergedPullRequests}/{delivery.requiredPullRequests}
            {delivery.provider === "meituan"
              ? ` · ${gt`Services`} ${delivery.releasedServices}/${delivery.changedServices}`
              : ""}
          </span>
        ) : null}
      </div>

      <h3
        data-privacy="title"
        className="break-words text-sm font-semibold leading-5 text-foreground"
      >
        {item.targetTitle}
      </h3>

      {triage !== undefined ? (
        <div className="grid grid-cols-[4rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs leading-5">
          <span className="font-medium text-muted-foreground">{gt`Problem`}</span>
          <span className="min-w-0 break-words text-foreground/90">{triage.problemSummary}</span>
          <span className="font-medium text-muted-foreground">
            {gt({ context: "triage summary label for suspected code files" })`Files`}
          </span>
          <span className="min-w-0 break-words font-mono text-foreground/90">
            {triage.suspectedFiles.length === 0
              ? gt`No files inferred yet`
              : triage.suspectedFiles.join(", ")}
          </span>
          {triage.missingInfo.trim() === "" ? null : (
            <>
              <span className="font-medium text-muted-foreground">
                {gt({ context: "triage summary label for missing information" })`Missing`}
              </span>
              <span className="min-w-0 break-words text-foreground/90">{triage.missingInfo}</span>
            </>
          )}
        </div>
      ) : item.summary.trim() === "" ? null : (
        <p data-privacy="title" className="text-xs leading-5 text-muted-foreground">
          {item.summary}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {primary !== null ? (
          <Button size="xs" variant="default" disabled={primary.disabled} onClick={primary.run}>
            {primary.busy ? <Spinner size="xs" /> : null}
            {primary.label}
          </Button>
        ) : null}
        {triage !== undefined && inbox.permissions.canActOnTriage ? (
          <>
            <Button
              size="xs"
              variant="outline"
              disabled={anyBusy}
              onClick={() => void inbox.runTriageAction(item, "clarify")}
            >
              {activeAction === "clarify" ? <Spinner size="xs" /> : null}
              {gt`Clarify`}
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={anyBusy}
              onClick={() => void inbox.runTriageAction(item, "add_todo")}
            >
              {activeAction === "add_todo" ? <Spinner size="xs" /> : null}
              {gt`Add to Todo`}
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={anyBusy}
              onClick={() => void inbox.runTriageAction(item, "ignore")}
            >
              {activeAction === "ignore" ? <Spinner size="xs" /> : null}
              {gt`Ignore`}
            </Button>
          </>
        ) : null}
        {delivery !== undefined ? (
          <>
            <Button size="xs" variant="outline" onClick={() => inbox.viewRequirement(item)}>
              <ExternalLinkIcon aria-hidden strokeWidth={1.5} />
              {gt`View requirement`}
            </Button>
            {delivery.canRefreshDelivery &&
            inbox.permissions.canRefreshDelivery &&
            !(primary !== null && primary.kind === "refresh_delivery") ? (
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={anyBusy}
                onClick={() => void inbox.refreshDeliveryStatus(item)}
              >
                {activeAction === "refresh_delivery" ? <Spinner size="xs" /> : null}
                {gt`Refresh delivery`}
              </Button>
            ) : null}
          </>
        ) : null}
        {showOpenThread ? (
          <Button size="xs" variant="outline" onClick={() => inbox.openThread(targetThreadId)}>
            {gt`Open thread`}
          </Button>
        ) : null}
        {showOpenLane ? (
          <Button
            size="xs"
            variant={showOpenThread ? "ghost-muted" : "outline"}
            onClick={() => onOpenLane(laneThreadId)}
          >
            {gt`Open lane`}
          </Button>
        ) : null}
        {dismissButton}
      </div>
    </article>
  );
}

function SettledReceiptRow({ receipt }: { readonly receipt: BotSettledReceipt }) {
  return (
    <div className="flex items-center gap-2 border-l-2 border-border py-1.5 pl-4 text-xs text-muted-foreground">
      <CheckIcon
        aria-hidden
        strokeWidth={1.5}
        className="size-3.5 shrink-0 text-muted-foreground"
      />
      <span data-privacy="title" className="min-w-0 truncate">
        <strong className="font-medium text-foreground">{receipt.actionLabel}</strong> ·{" "}
        {receipt.subject}
      </span>
    </div>
  );
}

/**
 * Pending Router decisions drawn as flat messages inside the conversation stream, with settled
 * decisions folding into one-line receipts. Renders nothing when there is nothing to show, so the
 * timeline keeps its normal empty state.
 */
export function BotStreamInbox({
  inbox,
  highlightedItemId,
  onOpenLane,
}: {
  readonly inbox: BotInboxActions;
  readonly highlightedItemId: string | null;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}) {
  if (inbox.items.length === 0 && inbox.settledReceipts.length === 0) return null;
  return (
    <div className="flex flex-col gap-5 py-4">
      {inbox.items.map((item) => (
        <InboxCard
          key={item.id}
          item={item}
          inbox={inbox}
          highlighted={highlightedItemId === item.id}
          onOpenLane={onOpenLane}
        />
      ))}
      {inbox.settledReceipts.map((receipt) => (
        <SettledReceiptRow key={receipt.id} receipt={receipt} />
      ))}
    </div>
  );
}
