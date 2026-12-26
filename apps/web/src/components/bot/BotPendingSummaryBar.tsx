import {
  canDismissBotRouterInboxItem,
  formatBotInboxSummary,
} from "@t3tools/client-runtime/bot-inbox";
import {
  botLaneTargetThreadId,
  type BotRouterInboxItem,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { botDecisionQuestionMsg, isBotApprovalPreviewTruncated } from "./botPetState";
import type { BotInboxActions } from "./useBotInboxActions";

export interface BotPendingSummaryBarProps {
  readonly environmentId: EnvironmentId;
  readonly inbox: BotInboxActions;
  readonly onOpenReview: (itemId?: string) => void;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
}

function isUrgentDangerItem(item: BotRouterInboxItem): boolean {
  if (item.kind === "watchdog_circuit_open" || item.kind === "watchdog_confirmation") {
    return true;
  }
  return (
    item.kind === "delivery_attention" &&
    (item.delivery?.reason === "delivery_exception" || item.delivery?.reason === "sync_error")
  );
}

export function BotPendingSummaryBar({
  inbox,
  onOpenReview,
  onOpenLane,
}: BotPendingSummaryBarProps) {
  const gt = useGT();
  const m = useMessages();
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);

  const needsYou = inbox.buckets.needsYou;
  const topItem = needsYou[0];
  if (topItem === undefined) return null;

  const isSingle = needsYou.length === 1;
  const expanded = isSingle && expandedItemId === topItem.id;
  const anyDanger = needsYou.some(isUrgentDangerItem);

  const activeAction = inbox.busyByItemId[topItem.id];
  const anyBusy = activeAction !== undefined;
  const targetThreadId = topItem.targetThreadId;
  const requestThreadId = topItem.requestThreadId ?? topItem.targetThreadId;
  const openThreadId =
    topItem.kind === "approval" || topItem.kind === "user_input"
      ? (topItem.requestThreadId ?? topItem.targetThreadId)
      : topItem.targetThreadId;

  const openItemThread = (threadId: ThreadId) => {
    if (botLaneTargetThreadId(threadId) !== null) {
      onOpenLane(threadId);
      return;
    }
    inbox.openThread(threadId);
  };

  const approval = topItem.kind === "approval" ? topItem.approval : undefined;
  const approvalPrompt = approval?.prompt?.trim() ?? "";
  const approvalTruncated = isBotApprovalPreviewTruncated(topItem);
  const approvalLive =
    approval !== undefined &&
    approval.responseCapability === "live" &&
    inbox.permissions.canRespondToRuntimeRequest &&
    requestThreadId !== null;
  const canDirectApprove = approvalLive && !approvalTruncated;
  const canAcceptForSession =
    canDirectApprove &&
    (approval?.options === undefined ||
      approval.options.some((option) => option.decision === "acceptForSession"));

  const firstQuestion = topItem.kind === "user_input" ? topItem.userInput?.questions[0] : undefined;
  const quickQuestion =
    firstQuestion !== undefined &&
    topItem.userInput !== undefined &&
    topItem.userInput.questions.length === 1 &&
    firstQuestion.multiSelect !== true &&
    topItem.userInput.responseCapability !== "not_resumable" &&
    inbox.permissions.canRespondToRuntimeRequest &&
    requestThreadId !== null &&
    firstQuestion.options.length >= 1 &&
    firstQuestion.options.length <= 4
      ? firstQuestion
      : null;

  const primary = topItem.kind === "approval" ? null : inbox.resolvePrimaryAction(topItem);
  const summaryBody = formatBotInboxSummary(topItem, m);
  const canDismissItem = inbox.permissions.canDismiss && canDismissBotRouterInboxItem(topItem);
  const canMute = inbox.permissions.canAct && targetThreadId !== null;

  return (
    <section
      aria-label={gt`Pending decisions`}
      data-bot-pending-summary-bar
      className="shrink-0 border-b border-border/60 bg-background/95"
    >
      <div className="flex min-h-10 items-center justify-between gap-3 px-4 py-1.5 sm:px-5">
        <button
          type="button"
          onClick={() => {
            if (isSingle) {
              setExpandedItemId(expanded ? null : topItem.id);
            } else {
              onOpenReview(topItem.id);
            }
          }}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              anyDanger ? "bg-destructive" : "bg-warning",
            )}
          />
          <span className="shrink-0 text-xs font-semibold tabular-nums text-foreground">
            {gt`${plural(
              { count: needsYou.length },
              {
                one: part`${{ count: needsYou.length }} pending`,
                other: part`${{ count: needsYou.length }} pending`,
              },
            )}`}
          </span>
          <span aria-hidden className="shrink-0 text-xs text-muted-foreground/60">
            ·
          </span>
          <span data-privacy="title" className="min-w-0 truncate text-xs text-muted-foreground">
            {topItem.targetTitle}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {isSingle ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-expanded={expanded}
              onClick={() => setExpandedItemId(expanded ? null : topItem.id)}
            >
              {expanded ? gt`Collapse` : gt`Expand`}
              <ChevronDownIcon
                aria-hidden
                strokeWidth={1.5}
                className={cn("size-3.5 transition-transform", expanded && "rotate-180")}
              />
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="secondary"
            onClick={() => onOpenReview(topItem.id)}
          >
            {isSingle ? gt`Review` : gt`Review one by one`}
            <ChevronRightIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
          </Button>
        </div>
      </div>

      {expanded ? (
        <div
          data-bot-pending-summary-preview
          className="scrollbar-gutter-both max-h-[min(30vh,10rem)] overflow-y-auto border-t border-border/50 bg-muted/30 px-4 py-3 sm:px-5"
        >
          <div className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-2.5">
            <div className="flex flex-col gap-0.5">
              <p className="text-xs font-semibold text-foreground">
                {m(botDecisionQuestionMsg(topItem))}
              </p>
              {summaryBody.trim() !== "" ? (
                <p
                  data-privacy="message"
                  className="line-clamp-2 text-xs leading-relaxed text-muted-foreground"
                >
                  {summaryBody}
                </p>
              ) : null}
            </div>

            {topItem.kind === "approval" && approvalPrompt !== "" ? (
              <pre
                data-privacy="message"
                className="max-h-20 overflow-y-auto rounded-lg bg-black/[0.04] px-3 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap break-all text-foreground/90 dark:bg-white/[0.06]"
              >
                {approvalPrompt}
              </pre>
            ) : null}

            {topItem.kind === "approval" && approvalTruncated ? (
              <div className="flex items-start gap-2 rounded-lg bg-warning/12 px-2.5 py-2 text-2xs text-warning-foreground">
                <AlertTriangleIcon
                  aria-hidden
                  strokeWidth={1.5}
                  className="mt-0.5 size-3.5 shrink-0"
                />
                <span>
                  {gt`Command preview is truncated. Direct approval is disabled until you inspect the full command in the thread.`}
                </span>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-1.5">
              {topItem.kind === "approval" ? (
                canDirectApprove ? (
                  <>
                    <Button
                      size="xs"
                      variant="default"
                      disabled={anyBusy}
                      onClick={() => void inbox.approve(topItem)}
                    >
                      {activeAction === "approve" ? <Spinner size="xs" /> : null}
                      {gt`Allow once`}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={anyBusy}
                      onClick={() => void inbox.decline(topItem)}
                    >
                      {activeAction === "decline" ? <Spinner size="xs" /> : null}
                      {gt`Decline`}
                    </Button>
                    {canAcceptForSession ? (
                      <Menu>
                        <MenuTrigger
                          render={
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              disabled={anyBusy}
                              aria-label={gt`More approval actions`}
                            />
                          }
                        >
                          <EllipsisIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
                        </MenuTrigger>
                        <MenuPopup align="start">
                          <MenuItem
                            disabled={anyBusy}
                            onClick={() => void inbox.approve(topItem, "acceptForSession")}
                          >
                            {gt`Allow for session`}
                          </MenuItem>
                        </MenuPopup>
                      </Menu>
                    ) : null}
                  </>
                ) : (
                  <>
                    {openThreadId !== null ? (
                      <Button
                        size="xs"
                        variant="default"
                        onClick={() => openItemThread(openThreadId)}
                      >
                        {gt`Open thread to inspect`}
                        <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                      </Button>
                    ) : null}
                    {approvalLive ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={anyBusy}
                        onClick={() => void inbox.decline(topItem)}
                      >
                        {activeAction === "decline" ? <Spinner size="xs" /> : null}
                        {gt`Decline`}
                      </Button>
                    ) : null}
                  </>
                )
              ) : quickQuestion !== null ? (
                quickQuestion.options.map((option, index) => (
                  <Button
                    key={`${option.value ?? option.label}:${option.description}`}
                    size="xs"
                    variant={index === 0 ? "default" : "outline"}
                    disabled={anyBusy}
                    onClick={() =>
                      void inbox.answerUserInput(topItem, {
                        [quickQuestion.id]: option.value ?? option.label,
                      })
                    }
                  >
                    <span data-privacy="message">{option.label}</span>
                  </Button>
                ))
              ) : (
                <>
                  {primary !== null ? (
                    <Button size="xs" variant="default" disabled={anyBusy} onClick={primary.run}>
                      {primary.busy ? <Spinner size="xs" /> : null}
                      {primary.label}
                    </Button>
                  ) : null}
                  {(topItem.kind === "watchdog_circuit_open" ||
                    topItem.kind === "watchdog_confirmation") &&
                  canMute ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={anyBusy}
                      onClick={() => void inbox.muteThread(topItem)}
                    >
                      {activeAction === "mute_1h" ? <Spinner size="xs" /> : null}
                      {gt`Mute 1h`}
                    </Button>
                  ) : null}
                  {topItem.kind === "delivery_attention" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => inbox.viewRequirement(topItem)}
                    >
                      {gt`View requirement`}
                    </Button>
                  ) : null}
                  {canDismissItem ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={anyBusy}
                      onClick={() => void inbox.dismiss(topItem)}
                    >
                      {activeAction === "dismiss" ? <Spinner size="xs" /> : null}
                      {gt`Dismiss`}
                    </Button>
                  ) : null}
                </>
              )}

              {openThreadId !== null && !(topItem.kind === "approval" && !canDirectApprove) ? (
                <span className="ml-auto flex shrink-0">
                  <Button size="xs" variant="ghost" onClick={() => openItemThread(openThreadId)}>
                    {gt`Open thread`}
                    <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                  </Button>
                </span>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
