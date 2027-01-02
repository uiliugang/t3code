import { useAtomValue } from "@effect/atom-react";
import {
  canDismissBotRouterInboxItem,
  formatBotInboxHeadline,
  formatBotInboxKindLabel,
  formatBotInboxSummary,
  formatDeliveryPullRequestShortRef,
  formatIssueTrackerLabel,
  isSafeBotExternalUrl,
  resolveBotLaneAttention,
} from "@t3tools/client-runtime/bot-inbox";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  botLaneTargetThreadId,
  resolveEnvironmentMachineKind,
  type BotRouterInboxItem,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  EllipsisIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { updateBotSupervision } from "../../lib/botSupervisionUpdates";
import { cn } from "../../lib/utils";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotEnvironmentTag } from "./botBriefShared";
import { BotPetIcon } from "./BotPetIcon";
import { isBotApprovalPreviewTruncated } from "./botPetState";
import { BOT_TOPBAR_ROW_CLASS } from "./botTopbar";
import type { BotInboxActions } from "./useBotInboxActions";

const POST_RESOLUTION_GUARD_MS = 300;

export interface BotReviewViewProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly botName: string;
  readonly environmentSelector: ReactNode;
  readonly inbox: BotInboxActions;
  readonly selectedItemId: string | null;
  readonly celebrating: boolean;
  readonly onSelectItem: (itemId: string | null) => void;
  readonly onBack: () => void;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
  readonly onRefreshOverview: () => void;
}

function itemDotClass(item: BotRouterInboxItem): string {
  if (
    item.kind === "watchdog_circuit_open" ||
    item.kind === "watchdog_confirmation" ||
    (item.kind === "delivery_attention" &&
      (item.delivery?.reason === "delivery_exception" || item.delivery?.reason === "sync_error"))
  ) {
    return "bg-destructive";
  }
  if (item.kind === "user_input" || item.kind === "decision_needed") return "bg-info";
  return "bg-warning";
}

function itemBadgeVariant(item: BotRouterInboxItem): "error" | "info" | "warning" | "secondary" {
  switch (item.kind) {
    case "watchdog_circuit_open":
      return "error";
    case "delivery_attention":
      return item.delivery?.reason === "delivery_exception" ||
        item.delivery?.reason === "sync_error"
        ? "error"
        : "info";
    case "approval":
    case "watchdog_confirmation":
    case "lane_attention":
      return "warning";
    case "user_input":
    case "decision_needed":
      return "info";
    default:
      return "secondary";
  }
}

function isRequirementTracker(value: string): value is "meituan" | "github" | "gitlab" | "linear" {
  return value === "meituan" || value === "github" || value === "gitlab" || value === "linear";
}

function isInteractiveKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"], [role="dialog"]',
    ) !== null
  );
}

export function BotReviewView({
  environmentId,
  environmentLabel,
  botName,
  environmentSelector,
  inbox,
  selectedItemId,
  celebrating,
  onSelectItem,
  onBack,
  onOpenLane,
  onRefreshOverview,
}: BotReviewViewProps) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const threads = useQuietThreadShells();
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const environmentMachineKind = resolveEnvironmentMachineKind(
    serverConfigs.get(environmentId) ?? null,
  );
  const canManageSupervision = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );

  const [mobileDetailOpen, setMobileDetailOpen] = useState(selectedItemId !== null);
  const [handledOpen, setHandledOpen] = useState(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [selectedProjectIdByItemId, setSelectedProjectIdByItemId] = useState<
    Record<string, ProjectId>
  >({});
  const [pausingItemId, setPausingItemId] = useState<string | null>(null);
  const [actionGuardActive, setActionGuardActive] = useState(false);

  const needsYou = inbox.buckets.needsYou;
  const updates = inbox.buckets.updates;
  const settledReceipts = inbox.settledReceipts;

  const activeItem =
    (selectedItemId !== null ? needsYou.find((item) => item.id === selectedItemId) : undefined) ??
    needsYou[0] ??
    null;
  const activeItemId = activeItem?.id ?? null;

  // Brief post-resolution cooldown prevents an accidental double-click or cross-device resolution
  // from approving the next queued item immediately.
  const prevStateRef = useRef<{
    readonly activeId: string | null;
    readonly queueIds: ReadonlySet<string>;
  }>({
    activeId: activeItemId,
    queueIds: new Set(needsYou.map((item) => item.id)),
  });
  const guardTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears any pending post-resolution guard timer on unmount
  useEffect(
    () => () => {
      if (guardTimerRef.current !== null) {
        window.clearTimeout(guardTimerRef.current);
        guardTimerRef.current = null;
      }
    },
    [],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 300ms post-resolution guard protects against accidental approval when queue shifts
  useEffect(() => {
    const previous = prevStateRef.current;
    const currentQueueIds = new Set(needsYou.map((item) => item.id));
    const shiftedAfterResolution =
      previous.activeId !== null &&
      activeItemId !== null &&
      previous.activeId !== activeItemId &&
      !currentQueueIds.has(previous.activeId);
    const switchedManually =
      previous.activeId !== null &&
      activeItemId !== null &&
      previous.activeId !== activeItemId &&
      currentQueueIds.has(previous.activeId);
    prevStateRef.current = { activeId: activeItemId, queueIds: currentQueueIds };

    if (activeItemId === null || switchedManually) {
      if (guardTimerRef.current !== null) {
        window.clearTimeout(guardTimerRef.current);
        guardTimerRef.current = null;
      }
      setActionGuardActive(false);
      return;
    }

    if (!shiftedAfterResolution) return;
    if (guardTimerRef.current !== null) {
      window.clearTimeout(guardTimerRef.current);
    }
    setActionGuardActive(true);
    guardTimerRef.current = window.setTimeout(() => {
      guardTimerRef.current = null;
      setActionGuardActive(false);
    }, POST_RESOLUTION_GUARD_MS);
  }, [activeItemId, needsYou]);

  // Safe j/k list navigation only; never binds approval or mutating actions to keyboard shortcuts.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches window keydown listener for j/k review queue navigation while mounted
  useEffect(() => {
    if (needsYou.length <= 1) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        isInteractiveKeyboardTarget(event.target)
      ) {
        return;
      }
      if (
        event.key !== "j" &&
        event.key !== "k" &&
        event.key !== "ArrowDown" &&
        event.key !== "ArrowUp"
      ) {
        return;
      }
      const currentIndex = needsYou.findIndex((item) => item.id === activeItemId);
      if (currentIndex < 0) return;
      const delta = event.key === "j" || event.key === "ArrowDown" ? 1 : -1;
      const nextIndex = Math.max(0, Math.min(needsYou.length - 1, currentIndex + delta));
      const nextItem = needsYou[nextIndex];
      if (nextItem !== undefined && nextItem.id !== activeItemId) {
        event.preventDefault();
        onSelectItem(nextItem.id);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeItemId, needsYou, onSelectItem]);

  const openItemThread = (threadId: ThreadId) => {
    if (botLaneTargetThreadId(threadId) !== null) {
      onOpenLane(threadId);
      return;
    }
    inbox.openThread(threadId);
  };

  const pauseThreadSupervision = async (item: BotRouterInboxItem) => {
    if (!canManageSupervision || item.targetThreadId === null || pausingItemId !== null) return;
    setPausingItemId(item.id);
    const result = await updateBotSupervision(environmentId, item.targetThreadId, "pause");
    setPausingItemId(null);
    if (result === null) return;
    if (result._tag === "Success") {
      onRefreshOverview();
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Supervision paused`,
          description: gt`You can resume supervision anytime from the Watching panel.`,
        }),
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not pause supervision`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const activeThreadShell =
    activeItem?.targetThreadId !== null && activeItem?.targetThreadId !== undefined
      ? (threads.find(
          (thread) =>
            thread.environmentId === environmentId && thread.id === activeItem.targetThreadId,
        ) ?? null)
      : null;

  const activeProjectTitle = (() => {
    if (activeItem === null) return null;
    if (activeItem.triage !== undefined) {
      const selectedId = selectedProjectIdByItemId[activeItem.id];
      const matched = activeItem.triage.candidateProjects?.find(
        (candidate) => candidate.projectId === selectedId,
      );
      return matched?.projectTitle ?? activeItem.triage.projectTitle ?? null;
    }
    if (activeItem.issueCreate?.projectTitle) return activeItem.issueCreate.projectTitle;
    const projectId = activeThreadShell?.projectId ?? activeItem.delivery?.projectId ?? null;
    if (projectId === null) return null;
    const project = projects.find(
      (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
    );
    if (project === undefined || project.isScratch) return null;
    return project.title;
  })();

  const renderDetailPane = (item: BotRouterInboxItem) => {
    const triage = item.kind === "triage_proposal" ? item.triage : undefined;
    const delivery = item.delivery;
    const issueCreate = item.kind === "issue_create_confirm" ? item.issueCreate : undefined;
    const candidateProjects = triage?.candidateProjects ?? [];
    const hasProjectChoices = candidateProjects.length > 1;
    const selectedCandidate = candidateProjects.find(
      (candidate) => candidate.projectId === selectedProjectIdByItemId[item.id],
    );
    const activeProjectId = selectedCandidate?.projectId ?? triage?.projectId;
    const activeTriageProjectTitle = selectedCandidate?.projectTitle ?? triage?.projectTitle;
    const projectOverride =
      hasProjectChoices && activeProjectId !== undefined
        ? { projectId: activeProjectId }
        : undefined;
    const primaryOptions =
      activeProjectId === undefined
        ? projectOverride
        : projectOverride !== undefined
          ? { ...projectOverride, selectedProjectId: activeProjectId }
          : { selectedProjectId: activeProjectId };

    const activeAction = inbox.busyByItemId[item.id];
    const anyBusy = activeAction !== undefined || pausingItemId === item.id;
    const actionsDisabled = anyBusy || actionGuardActive;

    const targetThreadId = item.targetThreadId;
    const requestThreadId = item.requestThreadId ?? item.targetThreadId;
    const openThreadId =
      item.kind === "approval" || item.kind === "user_input"
        ? (item.requestThreadId ?? item.targetThreadId)
        : item.targetThreadId;
    const laneThreadId = item.laneThreadId;
    const laneExists = laneThreadId !== null && inbox.existingLaneIds.has(String(laneThreadId));

    const approval = item.kind === "approval" ? item.approval : undefined;
    const approvalPrompt = approval?.prompt?.trim() ?? "";
    const approvalTruncated = isBotApprovalPreviewTruncated(item);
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

    const firstQuestion = item.kind === "user_input" ? item.userInput?.questions[0] : undefined;
    const userInputQuestions = item.kind === "user_input" ? (item.userInput?.questions ?? []) : [];
    const quickQuestion =
      firstQuestion !== undefined &&
      item.userInput !== undefined &&
      item.userInput.questions.length === 1 &&
      firstQuestion.multiSelect !== true &&
      item.userInput.responseCapability !== "not_resumable" &&
      inbox.permissions.canRespondToRuntimeRequest &&
      requestThreadId !== null &&
      firstQuestion.options.length >= 1 &&
      firstQuestion.options.length <= 4
        ? firstQuestion
        : null;

    const primary =
      item.kind === "approval" ? null : inbox.resolvePrimaryAction(item, primaryOptions);
    const kindLabel = formatBotInboxKindLabel(item, m);
    const headline = formatBotInboxHeadline(item, m);
    const summaryBody = formatBotInboxSummary(item, m);
    const showSummaryBody =
      summaryBody.trim() !== "" &&
      summaryBody.trim() !== headline.trim() &&
      summaryBody.trim() !== item.targetTitle.trim();
    const laneAttention = resolveBotLaneAttention(item);
    const matchedLanePr =
      laneAttention !== null && activeThreadShell !== null
        ? activeThreadShell.pullRequests.find((pr) => {
            if (
              laneAttention.prRef !== undefined &&
              `${pr.repository}#${pr.number}`.toLowerCase() === laneAttention.prRef.toLowerCase()
            ) {
              return true;
            }
            return laneAttention.prNumber !== undefined && pr.number === laneAttention.prNumber;
          })
        : undefined;
    const resolvedPrRef = (
      laneAttention?.prRef ??
      (matchedLanePr !== undefined ? `${matchedLanePr.repository}#${matchedLanePr.number}` : "")
    ).trim();
    const resolvedPrUrl = isSafeBotExternalUrl(laneAttention?.prUrl)
      ? laneAttention.prUrl
      : isSafeBotExternalUrl(matchedLanePr?.url)
        ? matchedLanePr.url
        : null;
    const timeLabel = formatRelativeTimeLabel(item.createdAt, undefined, m);
    const canDismissItem = inbox.permissions.canDismiss && canDismissBotRouterInboxItem(item);
    const canMute = inbox.permissions.canAct && targetThreadId !== null;
    const showSkipRelease =
      delivery !== undefined &&
      delivery.canSkipRelease === true &&
      inbox.permissions.canSkipRelease &&
      inbox.permissions.canRefreshDelivery;

    const isWatchdogItem =
      item.kind === "watchdog_circuit_open" || item.kind === "watchdog_confirmation";
    const watchdogFingerprint = isWatchdogItem ? (item.watchdog?.fingerprint?.trim() ?? "") : "";
    const watchdogDetail = isWatchdogItem ? (item.detail?.trim() ?? "") : "";
    const deliveryPullRequests = delivery?.pullRequests ?? [];
    const deliveryServices = delivery?.services ?? [];
    const issueTrackerLabel =
      issueCreate === undefined ? null : formatIssueTrackerLabel(issueCreate.tracker);
    const isGenericFallbackKind =
      item.kind !== "approval" &&
      quickQuestion === null &&
      item.kind !== "user_input" &&
      item.kind !== "decision_needed" &&
      !isWatchdogItem &&
      triage === undefined &&
      !(item.kind === "delivery_attention" && delivery !== undefined) &&
      item.kind !== "issue_create_confirm";

    return (
      <div className="flex h-full min-h-0 flex-col">
        <ScrollArea className="min-h-0 flex-1">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-5 px-5 py-6 sm:px-7">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="md:hidden"
                onClick={() => setMobileDetailOpen(false)}
              >
                <ArrowLeftIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
                {gt`Queue`}
              </Button>
              <Badge variant={itemBadgeVariant(item)} size="sm">
                {kindLabel}
              </Badge>
              <BotEnvironmentTag
                label={environmentLabel}
                machineKind={environmentMachineKind}
                size="xs"
              />
              {activeProjectTitle !== null ? (
                <span data-privacy="project" className="truncate">
                  {activeProjectTitle}
                </span>
              ) : null}
              {timeLabel !== "" ? (
                <span className="ml-auto shrink-0 tabular-nums text-2xs text-muted-foreground">
                  {timeLabel}
                </span>
              ) : null}
            </div>

            <div className="flex flex-col gap-1.5">
              <h2 className="text-lg font-semibold leading-snug text-foreground">{headline}</h2>
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm leading-snug">
                <span data-privacy="title" className="font-medium text-foreground/85">
                  {item.targetTitle}
                </span>
                {resolvedPrRef !== "" && !item.targetTitle.includes(resolvedPrRef) ? (
                  <span data-privacy="title" className="font-mono text-xs text-muted-foreground">
                    {resolvedPrRef}
                  </span>
                ) : null}
              </div>
            </div>

            <div className="flex flex-col gap-3 rounded-xl bg-muted/45 px-4 py-3.5">
              {showSummaryBody ? (
                <p
                  data-privacy="message"
                  className="text-sm leading-relaxed whitespace-pre-wrap text-foreground/90"
                >
                  {summaryBody}
                </p>
              ) : null}

              {item.kind === "approval" && approvalPrompt !== "" ? (
                <pre
                  data-privacy="message"
                  className="max-h-60 overflow-y-auto rounded-lg bg-background/80 px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all text-foreground"
                >
                  {approvalPrompt}
                </pre>
              ) : null}

              {item.kind === "approval" && approvalTruncated ? (
                <div className="flex items-start gap-2 rounded-lg bg-warning/14 px-3 py-2 text-xs leading-relaxed text-warning-foreground">
                  <AlertTriangleIcon
                    aria-hidden
                    strokeWidth={1.5}
                    className="mt-0.5 size-4 shrink-0"
                  />
                  <span>
                    {gt`This command preview is truncated. To prevent blind approval, inspect the full command in the original thread before allowing it.`}
                  </span>
                </div>
              ) : null}

              {item.kind === "approval" && !approvalLive ? (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {gt`This request cannot be approved directly from this view. Open the thread to inspect or continue.`}
                </p>
              ) : null}

              {item.kind === "user_input" && userInputQuestions.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {userInputQuestions.map((question) => (
                    <div key={question.id} className="flex flex-col gap-1">
                      <p data-privacy="message" className="text-xs font-medium text-foreground">
                        {question.question}
                      </p>
                      {question.options.length > 0 ? (
                        <ul className="flex flex-col gap-1 ps-3 text-xs text-muted-foreground">
                          {question.options.map((option) => (
                            <li
                              key={`${option.value ?? option.label}:${option.description}`}
                              data-privacy="message"
                            >
                              <span className="font-medium text-foreground/85">{option.label}</span>
                              {option.description.trim() !== "" ? `: ${option.description}` : ""}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  ))}
                  {quickQuestion === null ? (
                    <p className="text-xs text-muted-foreground">
                      {gt`Open the original thread to provide a full answer.`}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {isWatchdogItem && (watchdogFingerprint !== "" || watchdogDetail !== "") ? (
                <div className="flex flex-col gap-1 border-t border-border/50 pt-2.5 text-xs text-muted-foreground">
                  {watchdogFingerprint !== "" ? (
                    <span data-privacy="message" className="font-mono break-all text-foreground/80">
                      {watchdogFingerprint}
                    </span>
                  ) : null}
                  {watchdogDetail !== "" && watchdogDetail !== watchdogFingerprint ? (
                    <span data-privacy="message" className="break-words">
                      {watchdogDetail}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {item.kind === "delivery_attention" && delivery !== undefined ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {deliveryPullRequests.map((pr) => (
                    <Badge
                      key={pr.url}
                      variant={pr.merged ? "success" : "secondary"}
                      size="sm"
                      data-privacy="title"
                    >
                      {gt`${{ ref: formatDeliveryPullRequestShortRef(pr.url) }} · ${{ state: pr.merged ? gt`Merged` : gt`Awaiting merge` }}`}
                    </Badge>
                  ))}
                  {deliveryServices.map((service) => (
                    <Badge
                      key={`${service.appkey}/${service.target}`}
                      variant={service.released ? "success" : "secondary"}
                      size="sm"
                      data-privacy="title"
                    >
                      <span className="font-mono">{service.appkey}</span> · {service.target}
                    </Badge>
                  ))}
                </div>
              ) : null}

              {triage !== undefined ? (
                <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-t border-border/50 pt-2.5 text-xs">
                  <span className="font-medium text-muted-foreground">{gt`Issue`}</span>
                  <span className="font-mono text-foreground">
                    {formatIssueTrackerLabel(triage.tracker)}{" "}
                    <span data-privacy="title">{triage.displayKey}</span>
                  </span>
                  {activeTriageProjectTitle !== undefined ? (
                    <>
                      <span className="font-medium text-muted-foreground">{gt`Project`}</span>
                      {hasProjectChoices && inbox.permissions.canActOnTriage ? (
                        <div>
                          <Menu>
                            <MenuTrigger
                              render={
                                <Button size="xs" variant="outline" disabled={actionsDisabled} />
                              }
                            >
                              <span data-privacy="project" className="max-w-44 truncate">
                                {activeTriageProjectTitle}
                              </span>
                              <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
                            </MenuTrigger>
                            <MenuPopup align="start">
                              {candidateProjects.map((candidate) => (
                                <MenuItem
                                  key={candidate.projectId}
                                  disabled={actionsDisabled}
                                  onClick={() =>
                                    setSelectedProjectIdByItemId((prev) => ({
                                      ...prev,
                                      [item.id]: candidate.projectId,
                                    }))
                                  }
                                >
                                  {candidate.projectId === activeProjectId ? (
                                    <CheckIcon aria-hidden />
                                  ) : (
                                    <span aria-hidden className="size-3.5 shrink-0" />
                                  )}
                                  <MenuItemLabel data-privacy="project">
                                    {candidate.projectTitle}
                                  </MenuItemLabel>
                                </MenuItem>
                              ))}
                            </MenuPopup>
                          </Menu>
                        </div>
                      ) : (
                        <span data-privacy="project" className="text-foreground">
                          {activeTriageProjectTitle}
                        </span>
                      )}
                    </>
                  ) : null}
                  {triage.suspectedFiles.length > 0 ? (
                    <>
                      <span className="font-medium text-muted-foreground">{gt`Files`}</span>
                      <span
                        data-privacy="message"
                        className="font-mono break-words text-foreground/90"
                      >
                        {triage.suspectedFiles.join(", ")}
                      </span>
                    </>
                  ) : null}
                  {triage.missingInfo.trim() !== "" ? (
                    <>
                      <span className="font-medium text-muted-foreground">{gt`Missing`}</span>
                      <span data-privacy="message" className="break-words text-foreground/90">
                        {triage.missingInfo}
                      </span>
                    </>
                  ) : null}
                  {triage.matchedThread !== undefined ? (
                    <>
                      <span className="font-medium text-muted-foreground">{gt`Thread`}</span>
                      <span data-privacy="title" className="break-words text-foreground/90">
                        {triage.matchedThread.title}
                      </span>
                    </>
                  ) : null}
                </div>
              ) : null}

              {issueCreate !== undefined ? (
                <div className="flex flex-col gap-2 border-t border-border/50 pt-2.5 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {issueTrackerLabel !== null ? (
                      <Badge variant="secondary" size="sm">
                        {issueTrackerLabel}
                      </Badge>
                    ) : null}
                    {issueCreate.scope ? (
                      <span data-privacy="project" className="text-muted-foreground">
                        {issueCreate.scope}
                      </span>
                    ) : null}
                  </div>
                  {issueCreate.body !== undefined && issueCreate.body.trim() !== "" ? (
                    <p
                      data-privacy="message"
                      className="max-h-40 overflow-y-auto leading-relaxed whitespace-pre-wrap text-muted-foreground"
                    >
                      {issueCreate.body.trim()}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        </ScrollArea>

        <footer className="shrink-0 border-t border-border/60 bg-background px-5 py-3.5 sm:px-7">
          <div className="mx-auto flex w-full max-w-2xl flex-wrap items-center gap-2">
            {item.kind === "approval" ? (
              canDirectApprove ? (
                <>
                  <Button
                    size="sm"
                    variant="default"
                    disabled={actionsDisabled}
                    onClick={() => void inbox.approve(item)}
                  >
                    {activeAction === "approve" ? <Spinner size="xs" /> : null}
                    {gt`Allow once`}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={actionsDisabled}
                    onClick={() => void inbox.decline(item)}
                  >
                    {activeAction === "decline" ? <Spinner size="xs" /> : null}
                    {gt`Decline`}
                  </Button>
                  {canAcceptForSession ? (
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            disabled={actionsDisabled}
                            aria-label={gt`More approval actions`}
                          />
                        }
                      >
                        <EllipsisIcon className="size-4" aria-hidden strokeWidth={1.5} />
                      </MenuTrigger>
                      <MenuPopup align="start">
                        <MenuItem
                          disabled={actionsDisabled}
                          onClick={() => void inbox.approve(item, "acceptForSession")}
                        >
                          <div className="flex flex-col">
                            <span>{gt`Allow for session`}</span>
                            <span className="text-2xs text-muted-foreground">
                              {gt`Applies to matching requests in this thread session`}
                            </span>
                          </div>
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  ) : null}
                </>
              ) : (
                <>
                  {openThreadId !== null ? (
                    <Button
                      size="sm"
                      variant="default"
                      onClick={() => openItemThread(openThreadId)}
                    >
                      {gt`Open thread to inspect`}
                      <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                    </Button>
                  ) : null}
                  {approvalLive ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={actionsDisabled}
                      onClick={() => void inbox.decline(item)}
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
                  size="sm"
                  variant={index === 0 ? "default" : "outline"}
                  disabled={actionsDisabled}
                  onClick={() =>
                    void inbox.answerUserInput(item, {
                      [quickQuestion.id]: option.value ?? option.label,
                    })
                  }
                >
                  <span data-privacy="message">{option.label}</span>
                </Button>
              ))
            ) : item.kind === "user_input" ? (
              openThreadId !== null ? (
                <Button size="sm" variant="default" onClick={() => openItemThread(openThreadId)}>
                  {gt`Open thread to answer`}
                  <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                </Button>
              ) : null
            ) : isWatchdogItem ? (
              <>
                {primary !== null ? (
                  <Button
                    size="sm"
                    variant="default"
                    disabled={actionsDisabled}
                    onClick={primary.run}
                  >
                    {primary.busy ? <Spinner size="xs" /> : null}
                    {primary.label}
                  </Button>
                ) : null}
                {canMute ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={actionsDisabled}
                    onClick={() => void inbox.muteThread(item)}
                  >
                    {activeAction === "mute_1h" ? <Spinner size="xs" /> : null}
                    {gt`Mute 1h`}
                  </Button>
                ) : null}
                {(canManageSupervision && targetThreadId !== null) || canDismissItem ? (
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          disabled={actionsDisabled}
                          aria-label={gt`More actions`}
                        />
                      }
                    >
                      <EllipsisIcon className="size-4" aria-hidden strokeWidth={1.5} />
                    </MenuTrigger>
                    <MenuPopup align="start">
                      {canManageSupervision && targetThreadId !== null ? (
                        <MenuItem
                          disabled={actionsDisabled}
                          onClick={() => void pauseThreadSupervision(item)}
                        >
                          {gt`Pause supervision`}
                        </MenuItem>
                      ) : null}
                      {canDismissItem ? (
                        <MenuItem
                          disabled={actionsDisabled}
                          onClick={() => void inbox.dismiss(item)}
                        >
                          {gt`Dismiss`}
                        </MenuItem>
                      ) : null}
                    </MenuPopup>
                  </Menu>
                ) : null}
              </>
            ) : triage !== undefined ? (
              <>
                {primary !== null ? (
                  <Button
                    size="sm"
                    variant="default"
                    disabled={actionsDisabled}
                    onClick={primary.run}
                  >
                    {primary.busy ? <Spinner size="xs" /> : null}
                    {primary.label}
                  </Button>
                ) : null}
                {inbox.permissions.canActOnTriage ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={actionsDisabled}
                    onClick={() => void inbox.runTriageAction(item, "add_todo", projectOverride)}
                  >
                    {activeAction === "add_todo" ? <Spinner size="xs" /> : null}
                    {gt`Save to To do`}
                  </Button>
                ) : null}
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        disabled={actionsDisabled}
                        aria-label={gt`More actions`}
                      />
                    }
                  >
                    <EllipsisIcon className="size-4" aria-hidden strokeWidth={1.5} />
                  </MenuTrigger>
                  <MenuPopup align="start">
                    {inbox.permissions.canActOnTriage ? (
                      <>
                        <MenuItem
                          disabled={actionsDisabled}
                          onClick={() => void inbox.runTriageAction(item, "clarify")}
                        >
                          {gt`Clarify in chat`}
                        </MenuItem>
                        <MenuItem
                          disabled={actionsDisabled}
                          onClick={() => void inbox.runTriageAction(item, "ignore")}
                        >
                          {gt`Ignore`}
                        </MenuItem>
                        <MenuSeparator />
                      </>
                    ) : null}
                    <MenuItem
                      onClick={() =>
                        void navigate({
                          to: "/bot",
                          search: {
                            env: environmentId,
                            view: "ledger",
                            ledgerTab: "issues",
                            environmentId,
                            issueId: triage.issueKey,
                            issueUrl: triage.issueUrl,
                            issueProjectId: triage.projectId,
                            issueScope: triage.scope,
                            ...(isRequirementTracker(triage.tracker)
                              ? {
                                  issueProvider: triage.tracker,
                                  issueTracker: triage.tracker,
                                }
                              : {}),
                          },
                        })
                      }
                    >
                      {gt`Open issue`}
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </>
            ) : item.kind === "delivery_attention" && delivery !== undefined ? (
              <>
                {primary !== null ? (
                  <Button
                    size="sm"
                    variant="default"
                    disabled={actionsDisabled}
                    onClick={primary.run}
                  >
                    {primary.busy ? <Spinner size="xs" /> : null}
                    {primary.label}
                  </Button>
                ) : null}
                {showSkipRelease ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={actionsDisabled}
                    onClick={() => void inbox.skipRelease(item)}
                  >
                    {activeAction === "skip_release" ? <Spinner size="xs" /> : null}
                    {gt`Skip release & finish`}
                  </Button>
                ) : null}
                <Button size="sm" variant="outline" onClick={() => inbox.viewRequirement(item)}>
                  {gt`View requirement`}
                </Button>
              </>
            ) : item.kind === "decision_needed" ? (
              <>
                {openThreadId !== null ? (
                  <Button size="sm" variant="default" onClick={() => openItemThread(openThreadId)}>
                    {item.decision?.hasRenderedArtifact === true
                      ? gt`View design & reply`
                      : item.decision?.source === "proposed_plan"
                        ? gt`View plan`
                        : gt`Open thread to reply`}
                  </Button>
                ) : null}
                {canDismissItem ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={actionsDisabled}
                    onClick={() => void inbox.dismiss(item)}
                  >
                    {activeAction === "dismiss" ? <Spinner size="xs" /> : null}
                    {gt({ context: "verb, dismisses a bot inbox alert without acting" })`Dismiss`}
                  </Button>
                ) : null}
              </>
            ) : item.kind === "issue_create_confirm" ? (
              <>
                {primary !== null ? (
                  <Button
                    size="sm"
                    variant="default"
                    disabled={actionsDisabled}
                    onClick={primary.run}
                  >
                    {primary.busy ? <Spinner size="xs" /> : null}
                    {primary.label}
                  </Button>
                ) : null}
                {canDismissItem ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={actionsDisabled}
                    onClick={() => void inbox.dismiss(item)}
                  >
                    {activeAction === "dismiss" ? <Spinner size="xs" /> : null}
                    {gt({ context: "verb, dismisses a bot inbox alert without acting" })`Dismiss`}
                  </Button>
                ) : null}
              </>
            ) : (
              <>
                {openThreadId !== null ? (
                  <Button size="sm" variant="default" onClick={() => openItemThread(openThreadId)}>
                    {gt`Open thread to handle`}
                  </Button>
                ) : laneExists && laneThreadId !== null ? (
                  <Button size="sm" variant="default" onClick={() => onOpenLane(laneThreadId)}>
                    {gt`Open supervision`}
                  </Button>
                ) : null}
                {resolvedPrUrl !== null ? (
                  <Button
                    size="sm"
                    variant="outline"
                    render={<a href={resolvedPrUrl} target="_blank" rel="noopener noreferrer" />}
                  >
                    {gt`View PR`}
                    <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                  </Button>
                ) : null}
                {canDismissItem ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={actionsDisabled}
                    onClick={() => void inbox.dismiss(item)}
                  >
                    {activeAction === "dismiss" ? <Spinner size="xs" /> : null}
                    {gt({ context: "verb, dismisses a bot inbox alert without acting" })`Dismiss`}
                  </Button>
                ) : null}
              </>
            )}

            {isGenericFallbackKind &&
            openThreadId !== null &&
            laneExists &&
            laneThreadId !== null ? (
              <span className="ml-auto flex shrink-0">
                <Button size="sm" variant="ghost-muted" onClick={() => onOpenLane(laneThreadId)}>
                  {gt`Supervision log`}
                </Button>
              </span>
            ) : !isGenericFallbackKind &&
              openThreadId !== null &&
              item.kind !== "decision_needed" &&
              !(item.kind === "approval" && !canDirectApprove) &&
              !(item.kind === "user_input" && quickQuestion === null) ? (
              <span className="ml-auto flex shrink-0">
                <Button size="sm" variant="ghost" onClick={() => openItemThread(openThreadId)}>
                  {gt`Open thread`}
                  <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                </Button>
              </span>
            ) : null}
          </div>
        </footer>
      </div>
    );
  };

  return (
    <div data-bot-review-view className="flex h-full min-h-0 flex-col bg-background">
      <header
        className={cn(BOT_TOPBAR_ROW_CLASS, "justify-between gap-3 border-b border-border/60")}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Button type="button" size="xs" variant="ghost" onClick={onBack}>
            <ArrowLeftIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
            {gt`Back to chat`}
          </Button>
          <span aria-hidden className="text-border">
            /
          </span>
          <h1 className="truncate text-sm font-semibold text-foreground">
            {needsYou.length > 0 ? gt`Review (${{ count: needsYou.length }})` : gt`Review`}
          </h1>
          {environmentSelector !== null ? (
            environmentSelector
          ) : (
            <span
              data-privacy="project"
              className="hidden rounded-md bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground sm:inline-flex"
            >
              {environmentLabel}
            </span>
          )}
        </div>
        {needsYou.length > 1 ? (
          <span className="hidden text-2xs text-muted-foreground lg:inline-flex">
            {gt`Press j / k to navigate`}
          </span>
        ) : null}
      </header>

      {needsYou.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
          <BotPetIcon
            environmentId={environmentId}
            visualState={celebrating ? "celebrate" : "idle"}
            iconClassName="size-12"
          />
          <div className="flex max-w-sm flex-col gap-1">
            <h2 className="text-base font-semibold text-foreground">{gt`All caught up`}</h2>
            <p className="text-sm text-muted-foreground">
              {settledReceipts.length > 0
                ? gt`You handled ${plural(
                    { count: settledReceipts.length },
                    {
                      one: part`${{ count: settledReceipts.length }} decision`,
                      other: part`${{ count: settledReceipts.length }} decisions`,
                    },
                  )} in this session. ${{ name: botName }} is standing by.`
                : gt`No approvals, questions, or blockers need your call right now.`}
            </p>
          </div>
          <Button type="button" size="sm" variant="secondary" onClick={onBack}>
            {gt`Back to chat`}
          </Button>
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[272px_minmax(0,1fr)]">
          <aside
            aria-label={gt`Review queue`}
            className={cn(
              "flex min-h-0 flex-col border-border/60 md:border-r",
              mobileDetailOpen ? "hidden md:flex" : "flex",
            )}
          >
            <ScrollArea className="min-h-0 flex-1">
              <ul className="flex flex-col gap-0.5 p-2">
                {needsYou.map((item) => {
                  const isActive = item.id === activeItem?.id;
                  const timeLabel = formatRelativeTimeLabel(item.createdAt, undefined, m);
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        data-bot-review-item-id={item.id}
                        aria-current={isActive ? "true" : undefined}
                        onClick={() => {
                          onSelectItem(item.id);
                          setMobileDetailOpen(true);
                        }}
                        className={cn(
                          "flex w-full min-w-0 cursor-pointer flex-col gap-1 rounded-lg px-2.5 py-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          isActive
                            ? "bg-accent text-foreground"
                            : "text-foreground/85 hover:bg-muted/70",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                            <span
                              aria-hidden
                              className={cn("size-1.5 shrink-0 rounded-full", itemDotClass(item))}
                            />
                            <span className="truncate">{formatBotInboxKindLabel(item, m)}</span>
                          </span>
                          {timeLabel !== "" ? (
                            <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                              {timeLabel}
                            </span>
                          ) : null}
                        </div>
                        <span
                          data-privacy="title"
                          className="line-clamp-2 text-xs font-medium leading-snug text-foreground"
                        >
                          {item.targetTitle}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>

              {settledReceipts.length > 0 ? (
                <section className="border-t border-border/60 p-2">
                  <button
                    type="button"
                    aria-expanded={handledOpen}
                    onClick={() => setHandledOpen((value) => !value)}
                    className="flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                  >
                    <ChevronDownIcon
                      aria-hidden
                      strokeWidth={1.5}
                      className={cn("size-3.5 transition-transform", !handledOpen && "-rotate-90")}
                    />
                    <span>{gt`Handled (${{ count: settledReceipts.length }})`}</span>
                  </button>
                  {handledOpen ? (
                    <ul className="mt-1 flex flex-col gap-0.5">
                      {settledReceipts.map((receipt) => (
                        <li
                          key={receipt.id}
                          className="flex flex-col gap-0.5 rounded-lg px-2.5 py-1.5 text-2xs"
                        >
                          <span className="font-medium text-muted-foreground">
                            {receipt.actionLabel}
                          </span>
                          <span data-privacy="title" className="truncate text-foreground/80">
                            {receipt.subject}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </section>
              ) : null}

              {updates.length > 0 ? (
                <section className="border-t border-border/60 p-2">
                  <div className="flex items-center justify-between gap-1">
                    <button
                      type="button"
                      aria-expanded={updatesOpen}
                      onClick={() => setUpdatesOpen((value) => !value)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                    >
                      <ChevronDownIcon
                        aria-hidden
                        strokeWidth={1.5}
                        className={cn(
                          "size-3.5 transition-transform",
                          !updatesOpen && "-rotate-90",
                        )}
                      />
                      <span className="truncate">
                        {gt`Recent updates (${{ count: updates.length }})`}
                      </span>
                    </button>
                    {updatesOpen && inbox.permissions.canDismiss ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={inbox.clearingAllUpdates}
                        onClick={() => void inbox.dismissAllUpdates()}
                      >
                        {gt`Clear`}
                      </Button>
                    ) : null}
                  </div>
                  {updatesOpen ? (
                    <ul className="mt-1 flex flex-col gap-0.5">
                      {updates.map((group) => {
                        const busy = inbox.busyGroupKeys.has(group.key) || inbox.clearingAllUpdates;
                        const firstItem = group.items[0];
                        const summary =
                          firstItem === undefined ? "" : formatBotInboxSummary(firstItem, m);
                        return (
                          <li
                            key={group.key}
                            className="flex items-start gap-1.5 rounded-lg px-2.5 py-1.5 transition-colors hover:bg-muted/60"
                          >
                            <button
                              type="button"
                              disabled={group.targetThreadId === null}
                              onClick={() => {
                                if (group.targetThreadId !== null) {
                                  inbox.openThread(group.targetThreadId);
                                }
                              }}
                              className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left disabled:cursor-default"
                            >
                              <span
                                data-privacy="title"
                                className="truncate text-xs font-medium text-foreground"
                              >
                                {group.targetTitle}
                              </span>
                              {summary.trim() !== "" ? (
                                <span
                                  data-privacy="message"
                                  className="truncate text-2xs text-muted-foreground"
                                >
                                  {summary}
                                </span>
                              ) : null}
                            </button>
                            {inbox.permissions.canDismiss ? (
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                disabled={busy}
                                aria-label={gt`Dismiss update`}
                                onClick={() => void inbox.dismissGroup(group)}
                              >
                                {busy ? (
                                  <Spinner size="xs" />
                                ) : (
                                  <XIcon className="size-3" aria-hidden />
                                )}
                              </Button>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </section>
              ) : null}
            </ScrollArea>
          </aside>

          <main
            className={cn(
              "flex min-h-0 min-w-0 flex-col",
              mobileDetailOpen ? "flex" : "hidden md:flex",
            )}
          >
            {activeItem !== null ? renderDetailPane(activeItem) : null}
          </main>
        </div>
      )}
    </div>
  );
}
