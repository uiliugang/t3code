import {
  canDismissBotRouterInboxItem,
  formatBotInboxHeadline,
  formatBotInboxKindLabel,
  formatBotInboxSummary,
  formatDeliveryPullRequestShortRef,
  formatIssueTrackerLabel,
  isSafeBotExternalUrl,
  resolveBotLaneAttention,
  type ScopedBotRouterInboxItem,
} from "@t3tools/client-runtime/bot-inbox";
import type { EnvironmentMachineKind, ProjectId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  EllipsisIcon,
} from "lucide-react";
import { useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatRelativeTimeLabel, formatShortTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { BotEnvironmentTag } from "./botBriefShared";
import { isBotApprovalPreviewTruncated } from "./botPetState";
import type {
  MultiEnvBotInboxActions,
  MultiEnvBotSettledReceipt,
} from "./useMultiEnvBotInboxActions";

function isRequirementTracker(value: string): value is "meituan" | "github" | "gitlab" | "linear" {
  return value === "meituan" || value === "github" || value === "gitlab" || value === "linear";
}

export function decisionDotClass(item: ScopedBotRouterInboxItem["item"]): string {
  const laneReason = resolveBotLaneAttention(item)?.reason;
  if (
    item.kind === "watchdog_circuit_open" ||
    item.kind === "watchdog_confirmation" ||
    laneReason === "pr_blocker" ||
    laneReason === "run_failed" ||
    (item.kind === "delivery_attention" &&
      (item.delivery?.reason === "delivery_exception" || item.delivery?.reason === "sync_error"))
  ) {
    return "bg-destructive";
  }
  if (item.kind === "user_input" || item.kind === "decision_needed") return "bg-info";
  return "bg-warning";
}

export interface BotDecisionItemProps {
  readonly scopedItem: ScopedBotRouterInboxItem;
  readonly index?: number | undefined;
  readonly actions: MultiEnvBotInboxActions;
  readonly existingLaneKeys: ReadonlySet<string>;
  readonly projectTitle: string | null;
  readonly branch?: string | null | undefined;
  readonly pullRequestRef?: string | null | undefined;
  readonly pullRequestUrl?: string | null | undefined;
  readonly showEnvironment: boolean;
  readonly environmentMachineKind?: EnvironmentMachineKind | undefined;
  readonly density: "compact" | "editorial";
  readonly focused?: boolean | undefined;
  readonly selected?: boolean | undefined;
  readonly selectable?: boolean | undefined;
  readonly inlineReplyAvailable?: boolean | undefined;
  readonly headerAction?: ReactNode | undefined;
  readonly inlineReceipt?: MultiEnvBotSettledReceipt | null | undefined;
  readonly onFocus?: (() => void) | undefined;
  readonly onSelect?: ((event: ReactMouseEvent<HTMLElement>) => void) | undefined;
  readonly onBeforeNavigate?: (() => void) | undefined;
}

export function BotDecisionItem({
  scopedItem,
  actions,
  existingLaneKeys,
  projectTitle,
  pullRequestRef = null,
  pullRequestUrl = null,
  showEnvironment,
  environmentMachineKind = "server",
  density,
  focused = false,
  selected = false,
  selectable = false,
  inlineReplyAvailable = false,
  headerAction,
  inlineReceipt = null,
  onFocus,
  onSelect,
  onBeforeNavigate,
}: BotDecisionItemProps) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | null>(null);

  const { item, environmentId, environmentLabel, key } = scopedItem;
  const perms = actions.permissionsFor(environmentId);
  const compact = density === "compact";
  const buttonSize = compact ? "xs" : "sm";
  const iconButtonSize = compact ? "icon-xs" : "icon-sm";

  const triage = item.kind === "triage_proposal" ? item.triage : undefined;
  const delivery = item.delivery;
  const issueCreate = item.kind === "issue_create_confirm" ? item.issueCreate : undefined;
  const candidateProjects = triage?.candidateProjects ?? [];
  const hasProjectChoices = candidateProjects.length > 1;
  const selectedCandidate = candidateProjects.find(
    (candidate) => candidate.projectId === selectedProjectId,
  );
  const activeProjectId = selectedCandidate?.projectId ?? triage?.projectId;
  const activeTriageProjectTitle = selectedCandidate?.projectTitle ?? triage?.projectTitle;
  const resolvedProjectTitle =
    triage !== undefined
      ? (activeTriageProjectTitle ?? projectTitle)
      : (issueCreate?.projectTitle ?? projectTitle);
  const projectOverride =
    hasProjectChoices && activeProjectId !== undefined ? { projectId: activeProjectId } : undefined;
  const primaryOptions =
    activeProjectId === undefined
      ? projectOverride
      : projectOverride !== undefined
        ? { ...projectOverride, selectedProjectId: activeProjectId }
        : { selectedProjectId: activeProjectId };

  const activeAction = actions.busyByKey[key];
  const anyBusy = activeAction !== undefined || actions.pausingKey === key;
  const actionsDisabled = anyBusy || actions.actionGuardActive;

  const targetThreadId = item.targetThreadId;
  const requestThreadId = item.requestThreadId ?? item.targetThreadId;
  const openThreadId =
    item.kind === "approval" || item.kind === "user_input"
      ? (item.requestThreadId ?? item.targetThreadId)
      : item.targetThreadId;
  const laneThreadId = item.laneThreadId;
  const laneExists =
    laneThreadId !== null && existingLaneKeys.has(`${environmentId}:${String(laneThreadId)}`);

  const approval = item.kind === "approval" ? item.approval : undefined;
  const approvalPrompt = approval?.prompt?.trim() ?? "";
  const approvalTruncated = isBotApprovalPreviewTruncated(item);
  const approvalLive =
    approval !== undefined &&
    approval.responseCapability === "live" &&
    perms.canRespondToRuntimeRequest &&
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
    perms.canRespondToRuntimeRequest &&
    requestThreadId !== null &&
    firstQuestion.options.length >= 1 &&
    firstQuestion.options.length <= 4
      ? firstQuestion
      : null;

  const primary =
    item.kind === "approval" ? null : actions.resolvePrimaryAction(scopedItem, primaryOptions);
  const kindLabel = formatBotInboxKindLabel(item, m);
  const headline = formatBotInboxHeadline(item, m);
  const summaryBody = formatBotInboxSummary(item, m);
  const recentMessages = item.recentMessages ?? [];
  const latestRecentText = recentMessages.at(-1)?.text.trim() ?? "";
  const showSummaryBody =
    summaryBody.trim() !== "" &&
    summaryBody.trim() !== headline.trim() &&
    summaryBody.trim() !== item.targetTitle.trim() &&
    summaryBody.trim() !== latestRecentText;
  const laneAttention = resolveBotLaneAttention(item);
  const resolvedPrRef = (pullRequestRef ?? laneAttention?.prRef ?? "").trim();
  const resolvedPrUrl = isSafeBotExternalUrl(pullRequestUrl)
    ? pullRequestUrl
    : isSafeBotExternalUrl(laneAttention?.prUrl)
      ? laneAttention.prUrl
      : null;
  const timeLabel = formatRelativeTimeLabel(item.createdAt, undefined, m);
  const canDismissItem = perms.canDismiss && canDismissBotRouterInboxItem(item);
  const canMute = perms.canAct && targetThreadId !== null;
  const showSkipRelease =
    delivery !== undefined &&
    delivery.canSkipRelease === true &&
    perms.canSkipRelease &&
    perms.canRefreshDelivery;
  const showSecondaryCreateMcm =
    item.kind === "delivery_attention" &&
    delivery !== undefined &&
    primary?.kind !== "create_mcm" &&
    (delivery.activeMcmThreadId !== undefined ||
      (delivery.canCreateMcm === true && perms.canCreateMcm));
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

  const openOriginalThread = () => {
    if (openThreadId === null) return;
    actions.openThread(environmentId, openThreadId);
  };

  const handleCardClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (onSelect !== undefined) {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('button, a, input, textarea, select, [role="menuitem"], [role="menu"]') !==
          null
      ) {
        return;
      }
      if (event.shiftKey) {
        event.preventDefault();
      }
      onSelect(event);
      return;
    }
    onFocus?.();
  };

  return (
    <article
      data-bot-decision-key={key}
      data-focused={focused ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      onMouseDown={(event) => {
        if (onSelect !== undefined && event.shiftKey) {
          event.preventDefault();
        }
      }}
      onClick={handleCardClick}
      className={cn(
        "flex min-w-0 flex-col gap-3 transition-colors",
        compact ? "px-4 py-4 hover:bg-muted/25" : "border-b border-border/55 py-5 last:border-b-0",
        selectable && compact && "cursor-pointer border-l-2",
        selectable &&
          compact &&
          (selected ? "border-l-foreground bg-muted/40" : "border-l-transparent"),
        !selectable && focused && compact && "bg-muted/45 ring-1 ring-inset ring-border/80",
        focused && !compact && "bg-muted/35",
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground/80">
          <span
            aria-hidden
            className={cn("size-1.5 shrink-0 rounded-full", decisionDotClass(item))}
          />
          <span>{kindLabel}</span>
        </span>
        {showEnvironment ? (
          <BotEnvironmentTag
            label={environmentLabel}
            machineKind={environmentMachineKind}
            size="xs"
          />
        ) : null}
        {resolvedProjectTitle !== null && resolvedProjectTitle.trim() !== "" ? (
          <>
            {!showEnvironment ? (
              <span aria-hidden className="text-muted-foreground/45">
                ·
              </span>
            ) : null}
            <span data-privacy="project" className="truncate">
              {resolvedProjectTitle}
            </span>
          </>
        ) : null}
        {headerAction !== undefined || (selectable && selected) || timeLabel !== "" ? (
          <span className="ml-auto flex shrink-0 items-center gap-2">
            {headerAction}
            {selectable && selected ? (
              <span className="inline-flex items-center gap-0.5 text-2xs font-medium text-foreground">
                <CheckIcon aria-hidden strokeWidth={1.75} className="size-3" />
                <span>{gt`Selected`}</span>
              </span>
            ) : null}
            {timeLabel !== "" ? (
              <span className="text-2xs tabular-nums text-muted-foreground/75">{timeLabel}</span>
            ) : null}
          </span>
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5">
        <h3
          className={cn(
            "font-semibold leading-snug text-foreground",
            compact ? "text-sm" : "text-base",
          )}
        >
          {headline}
        </h3>
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs leading-snug">
          <span data-privacy="title" className="font-medium text-foreground/75">
            {item.targetTitle}
          </span>
          {resolvedPrRef !== "" && !item.targetTitle.includes(resolvedPrRef) ? (
            <span data-privacy="title" className="font-mono text-2xs text-muted-foreground">
              {resolvedPrRef}
            </span>
          ) : null}
        </div>
        {showSummaryBody ? (
          <p
            data-privacy="message"
            className={cn(
              "leading-relaxed whitespace-pre-wrap text-muted-foreground",
              compact ? "text-xs" : "text-sm",
            )}
          >
            {summaryBody}
          </p>
        ) : null}
      </div>

      {recentMessages.length > 0 ? (
        <div
          data-bot-recent-messages=""
          className="flex flex-col gap-2 border-l-2 border-border pl-3"
        >
          {recentMessages.map((entry, idx) => (
            <div key={`${entry.role}:${entry.createdAt ?? idx}`} className="flex flex-col gap-0.5">
              <span className="text-2xs font-medium text-muted-foreground">
                {entry.role === "user" ? gt`You` : gt`Agent`}
              </span>
              <p
                data-privacy="message"
                className="line-clamp-3 text-xs leading-relaxed whitespace-pre-wrap text-foreground/85"
              >
                {entry.text}
              </p>
            </div>
          ))}
        </div>
      ) : null}

      {item.kind === "approval" && approvalPrompt !== "" ? (
        <pre
          data-privacy="message"
          className={cn(
            "overflow-y-auto rounded-lg bg-muted/55 px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all text-foreground",
            compact ? "max-h-32" : "max-h-56",
          )}
        >
          {approvalPrompt}
        </pre>
      ) : null}

      {item.kind === "approval" && approvalTruncated ? (
        <div
          role="note"
          className="flex items-start gap-2 rounded-lg bg-warning/12 px-3 py-2 text-xs leading-relaxed text-warning-foreground"
        >
          <AlertTriangleIcon aria-hidden strokeWidth={1.5} className="mt-0.5 size-4 shrink-0" />
          <span>
            {gt`Command preview is truncated. Direct approval is disabled to prevent blind approval. Inspect the full command in the original thread first.`}
          </span>
        </div>
      ) : null}

      {item.kind === "approval" && !approvalLive ? (
        <p className="text-xs leading-relaxed text-muted-foreground">
          {gt`This request cannot be approved directly from this view. Open the original thread to inspect or continue.`}
        </p>
      ) : null}

      {item.kind === "user_input" && userInputQuestions.length > 0 ? (
        <div className="flex flex-col gap-1.5 rounded-lg bg-muted/40 px-3 py-2.5">
          {userInputQuestions.map((question) => (
            <div key={question.id} className="flex flex-col gap-1">
              <p data-privacy="message" className="text-xs font-medium text-foreground">
                {question.question}
              </p>
              {question.options.length > 0 ? (
                <ul className="m-0 flex list-none flex-col gap-0.5 ps-2 text-xs text-muted-foreground">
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
        <div className="flex flex-col gap-1 rounded-lg bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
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

      {item.kind === "delivery_attention" &&
      delivery !== undefined &&
      (deliveryPullRequests.length > 0 || deliveryServices.length > 0) ? (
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
        <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 rounded-lg bg-muted/40 px-3 py-2.5 text-xs">
          <span className="font-medium text-muted-foreground">{gt`Issue`}</span>
          <span className="font-mono text-foreground">
            {formatIssueTrackerLabel(triage.tracker)}{" "}
            <span data-privacy="title">{triage.displayKey}</span>
          </span>
          {activeTriageProjectTitle !== undefined ? (
            <>
              <span className="font-medium text-muted-foreground">{gt`Project`}</span>
              {hasProjectChoices && perms.canActOnTriage ? (
                <div>
                  <Menu>
                    <MenuTrigger
                      render={<Button size="xs" variant="outline" disabled={actionsDisabled} />}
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
                          onClick={() => setSelectedProjectId(candidate.projectId)}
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
              <span data-privacy="message" className="font-mono break-words text-foreground/90">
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
        <div className="flex flex-col gap-1.5 rounded-lg bg-muted/40 px-3 py-2.5 text-xs">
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
              className="max-h-36 overflow-y-auto leading-relaxed whitespace-pre-wrap text-muted-foreground"
            >
              {issueCreate.body.trim()}
            </p>
          ) : null}
        </div>
      ) : null}

      {inlineReceipt !== null ? (
        <p className="flex items-center gap-1.5 text-2xs text-muted-foreground">
          <CheckIcon aria-hidden strokeWidth={1.5} className="size-3 shrink-0" />
          <span>{inlineReceipt.actionLabel}</span>
          <span aria-hidden>·</span>
          <span className="tabular-nums">
            {formatShortTimestamp(new Date(inlineReceipt.settledAt).toISOString(), timestampFormat)}
          </span>
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {item.kind === "approval" ? (
          canDirectApprove ? (
            <>
              <Button
                size={buttonSize}
                variant="default"
                disabled={actionsDisabled}
                onClick={() => void actions.approve(scopedItem)}
              >
                {activeAction === "approve" ? <Spinner size="xs" /> : null}
                {gt`Allow once`}
              </Button>
              <Button
                size={buttonSize}
                variant="outline"
                disabled={actionsDisabled}
                onClick={() => void actions.decline(scopedItem)}
              >
                {activeAction === "decline" ? <Spinner size="xs" /> : null}
                {gt`Decline`}
              </Button>
              {canAcceptForSession ? (
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size={iconButtonSize}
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
                      onClick={() => void actions.approve(scopedItem, "acceptForSession")}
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
                <Button size={buttonSize} variant="default" onClick={openOriginalThread}>
                  {gt`Open thread to inspect`}
                  <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                </Button>
              ) : null}
              {approvalLive ? (
                <Button
                  size={buttonSize}
                  variant="outline"
                  disabled={actionsDisabled}
                  onClick={() => void actions.decline(scopedItem)}
                >
                  {activeAction === "decline" ? <Spinner size="xs" /> : null}
                  {gt`Decline`}
                </Button>
              ) : null}
            </>
          )
        ) : quickQuestion !== null ? (
          quickQuestion.options.map((option, optionIndex) => (
            <Button
              key={`${option.value ?? option.label}:${option.description}`}
              size={buttonSize}
              variant={optionIndex === 0 ? "default" : "outline"}
              disabled={actionsDisabled}
              onClick={() =>
                void actions.answerUserInput(scopedItem, {
                  [quickQuestion.id]: option.value ?? option.label,
                })
              }
            >
              <span data-privacy="message">{option.label}</span>
            </Button>
          ))
        ) : item.kind === "user_input" ? (
          openThreadId !== null ? (
            <Button size={buttonSize} variant="default" onClick={openOriginalThread}>
              {gt`Open thread to answer`}
              <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
            </Button>
          ) : null
        ) : isWatchdogItem ? (
          <>
            {primary !== null ? (
              <Button
                size={buttonSize}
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
                size={buttonSize}
                variant="outline"
                disabled={actionsDisabled}
                onClick={() => void actions.muteThread(scopedItem)}
              >
                {activeAction === "mute_1h" ? <Spinner size="xs" /> : null}
                {gt`Mute 1h`}
              </Button>
            ) : null}
            {(perms.canManageSupervision && targetThreadId !== null) || canDismissItem ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      size={iconButtonSize}
                      variant="ghost"
                      disabled={actionsDisabled}
                      aria-label={gt`More actions`}
                    />
                  }
                >
                  <EllipsisIcon className="size-4" aria-hidden strokeWidth={1.5} />
                </MenuTrigger>
                <MenuPopup align="start">
                  {perms.canManageSupervision && targetThreadId !== null ? (
                    <MenuItem
                      disabled={actionsDisabled}
                      onClick={() => void actions.pauseSupervision(scopedItem)}
                    >
                      {gt`Pause supervision`}
                    </MenuItem>
                  ) : null}
                  {canDismissItem ? (
                    <MenuItem
                      disabled={actionsDisabled}
                      onClick={() => void actions.dismiss(scopedItem)}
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
                size={buttonSize}
                variant="default"
                disabled={actionsDisabled}
                onClick={primary.run}
              >
                {primary.busy ? <Spinner size="xs" /> : null}
                {primary.label}
              </Button>
            ) : null}
            {perms.canActOnTriage ? (
              <Button
                size={buttonSize}
                variant="outline"
                disabled={actionsDisabled}
                onClick={() =>
                  void actions.runTriageAction(scopedItem, "add_todo", projectOverride)
                }
              >
                {activeAction === "add_todo" ? <Spinner size="xs" /> : null}
                {gt`Save to To do`}
              </Button>
            ) : null}
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size={iconButtonSize}
                    variant="ghost"
                    disabled={actionsDisabled}
                    aria-label={gt`More actions`}
                  />
                }
              >
                <EllipsisIcon className="size-4" aria-hidden strokeWidth={1.5} />
              </MenuTrigger>
              <MenuPopup align="start">
                {perms.canActOnTriage ? (
                  <>
                    <MenuItem
                      disabled={actionsDisabled}
                      onClick={() => void actions.runTriageAction(scopedItem, "clarify")}
                    >
                      {gt`Clarify in chat`}
                    </MenuItem>
                    <MenuItem
                      disabled={actionsDisabled}
                      onClick={() => void actions.runTriageAction(scopedItem, "ignore")}
                    >
                      {gt`Ignore`}
                    </MenuItem>
                    <MenuSeparator />
                  </>
                ) : null}
                <MenuItem
                  onClick={() => {
                    onBeforeNavigate?.();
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
                          ? { issueProvider: triage.tracker, issueTracker: triage.tracker }
                          : {}),
                      },
                    });
                  }}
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
                size={buttonSize}
                variant="default"
                disabled={actionsDisabled}
                onClick={primary.run}
              >
                {primary.busy ? <Spinner size="xs" /> : null}
                {primary.label}
              </Button>
            ) : null}
            {showSecondaryCreateMcm &&
            item.kind === "delivery_attention" &&
            delivery !== undefined ? (
              <Button
                size={buttonSize}
                variant="outline"
                disabled={actionsDisabled}
                onClick={() => void actions.createMcm(scopedItem)}
              >
                {activeAction === "create_mcm" ? <Spinner size="xs" /> : null}
                {delivery.activeMcmThreadId !== undefined ? gt`Open MCM session` : gt`Create MCM`}
              </Button>
            ) : null}
            {showSkipRelease ? (
              <Button
                size={buttonSize}
                variant="outline"
                disabled={actionsDisabled}
                onClick={() => void actions.skipRelease(scopedItem)}
              >
                {activeAction === "skip_release" ? <Spinner size="xs" /> : null}
                {gt`Skip release & finish`}
              </Button>
            ) : null}
            <Button
              size={buttonSize}
              variant="outline"
              onClick={() => actions.viewRequirement(scopedItem)}
            >
              {gt`View requirement`}
            </Button>
          </>
        ) : item.kind === "decision_needed" ? (
          <>
            {openThreadId !== null ? (
              <Button size={buttonSize} variant="default" onClick={openOriginalThread}>
                {item.decision?.hasRenderedArtifact === true
                  ? gt`View design & reply`
                  : item.decision?.source === "proposed_plan"
                    ? gt`View plan`
                    : gt`Open thread to reply`}
              </Button>
            ) : null}
            {canDismissItem ? (
              <Button
                size={buttonSize}
                variant="outline"
                disabled={actionsDisabled}
                onClick={() => void actions.dismiss(scopedItem)}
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
                size={buttonSize}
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
                size={buttonSize}
                variant="outline"
                disabled={actionsDisabled}
                onClick={() => void actions.dismiss(scopedItem)}
              >
                {activeAction === "dismiss" ? <Spinner size="xs" /> : null}
                {gt({ context: "verb, dismisses a bot inbox alert without acting" })`Dismiss`}
              </Button>
            ) : null}
          </>
        ) : (
          <>
            {!inlineReplyAvailable && openThreadId !== null ? (
              <Button size={buttonSize} variant="default" onClick={openOriginalThread}>
                {gt`Open thread to handle`}
              </Button>
            ) : !inlineReplyAvailable && laneExists && laneThreadId !== null ? (
              <Button
                size={buttonSize}
                variant="default"
                onClick={() => actions.openLane(environmentId, laneThreadId)}
              >
                {gt`Open supervision`}
              </Button>
            ) : null}
            {resolvedPrUrl !== null ? (
              <Button
                size={buttonSize}
                variant="outline"
                render={<a href={resolvedPrUrl} target="_blank" rel="noopener noreferrer" />}
              >
                {gt`View PR`}
                <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
              </Button>
            ) : null}
            {canDismissItem ? (
              <Button
                size={buttonSize}
                variant="outline"
                disabled={actionsDisabled}
                onClick={() => void actions.dismiss(scopedItem)}
              >
                {activeAction === "dismiss" ? <Spinner size="xs" /> : null}
                {gt({ context: "verb, dismisses a bot inbox alert without acting" })`Dismiss`}
              </Button>
            ) : null}
            {inlineReplyAvailable && laneExists && laneThreadId !== null ? (
              <Button
                size={buttonSize}
                variant="ghost-muted"
                onClick={() => actions.openLane(environmentId, laneThreadId)}
              >
                {gt`Supervision log`}
              </Button>
            ) : null}
          </>
        )}

        {isGenericFallbackKind &&
        !inlineReplyAvailable &&
        openThreadId !== null &&
        laneExists &&
        laneThreadId !== null ? (
          <span className="ml-auto flex shrink-0">
            <Button
              size={buttonSize}
              variant="ghost-muted"
              onClick={() => actions.openLane(environmentId, laneThreadId)}
            >
              {gt`Supervision log`}
            </Button>
          </span>
        ) : ((isGenericFallbackKind && inlineReplyAvailable) || !isGenericFallbackKind) &&
          openThreadId !== null &&
          item.kind !== "decision_needed" &&
          !(item.kind === "approval" && !canDirectApprove) &&
          !(item.kind === "user_input" && quickQuestion === null) ? (
          <span className="ml-auto flex shrink-0">
            <Button size={buttonSize} variant="ghost" onClick={openOriginalThread}>
              {gt`Open thread`}
              <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
            </Button>
          </span>
        ) : null}
      </div>
    </article>
  );
}

export function BotSettledReceiptRow({
  receipt,
  showEnvironment,
  environmentMachineKind = "server",
  density,
  onOpenThread,
}: {
  readonly receipt: MultiEnvBotSettledReceipt;
  readonly showEnvironment: boolean;
  readonly environmentMachineKind?: EnvironmentMachineKind | undefined;
  readonly density: "compact" | "editorial";
  readonly onOpenThread?: (() => void) | undefined;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const timeLabel = formatShortTimestamp(
    new Date(receipt.settledAt).toISOString(),
    timestampFormat,
  );
  const compact = density === "compact";

  return (
    <div
      data-bot-settled-receipt-key={receipt.key}
      className={cn(
        "flex items-center gap-2.5 text-xs text-muted-foreground",
        compact ? "rounded-lg px-3 py-2" : "border-b border-border/45 py-3 last:border-b-0",
      )}
    >
      <CheckIcon
        aria-hidden
        strokeWidth={1.5}
        className="size-3.5 shrink-0 text-muted-foreground/75"
      />
      <span className="shrink-0 font-medium text-muted-foreground">{receipt.actionLabel}</span>
      <span aria-hidden className="text-muted-foreground/40">
        ·
      </span>
      {onOpenThread !== undefined && receipt.targetThreadId !== null ? (
        <button
          type="button"
          data-privacy="title"
          onClick={onOpenThread}
          className="min-w-0 flex-1 cursor-pointer truncate text-left text-muted-foreground/85 underline-offset-2 hover:text-foreground hover:underline"
        >
          {receipt.subject}
        </button>
      ) : (
        <span data-privacy="title" className="min-w-0 flex-1 truncate text-muted-foreground/85">
          {receipt.subject}
        </span>
      )}
      {showEnvironment ? (
        <BotEnvironmentTag
          label={receipt.environmentLabel}
          machineKind={environmentMachineKind}
          size="xs"
          className="hidden sm:inline-flex"
        />
      ) : null}
      {timeLabel !== "" ? (
        <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground/70">
          {timeLabel}
        </span>
      ) : null}
    </div>
  );
}
