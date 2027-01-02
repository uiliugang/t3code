import type { BotLedgerDelivery } from "@t3tools/client-runtime/bot-ledger";
import { botLedgerItemDisplayStatus } from "@t3tools/client-runtime/bot-ledger";
import {
  canManageMeituanRelease,
  DELIVERY_PROGRESS_LABELS,
  requirementTrackerLabel,
  shortCommitSha,
  verificationBadge,
  workItemBlockedByVerification,
  workItemNeedsDeliveryAcceptance,
  workItemVerificationActive,
} from "@t3tools/client-runtime/work-item";
import {
  parseBranchIssueUrl,
  type DeliverySummary,
  type ProjectId,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArrowRightIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  FolderIcon,
  ImageIcon,
  ListTodoIcon,
  PlusIcon,
  RefreshCwIcon,
  ServerIcon,
  Undo2Icon,
  type LucideIcon,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { cn } from "../../lib/utils";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { markdownTextPreview } from "../chat/timelineMinimapItems";
import { issueTrackerPresentation } from "../issue/issuePresentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { BotHandoffImageStrip, type BotHandoffImagesController } from "./BotHandoffImages";
import { toastManager } from "../ui/toast";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "../ui/menu";
import { Select, SelectTrigger, SelectValue, SelectItem, SelectPopup } from "../ui/select";
import { Spinner } from "../ui/spinner";
import {
  ledgerColumns,
  ledgerEntryKey,
  ledgerRecord,
  type LedgerEntry,
  type LedgerColumn,
  type LedgerIssue,
} from "./botLedgerEntries";

type Props = {
  board: boolean;
  showVerifiedRuns: boolean;
  columns: Record<LedgerColumn, LedgerEntry[]>;
  projectNames: ReadonlyMap<string, string>;
  nowMs: number;
  todoFolded: boolean;
  setTodoFolded: (folded: boolean) => void;
  loadingIssues: boolean;
  canCreate: boolean;
  canStart: boolean;
  canComplete: boolean;
  canRefreshDelivery: boolean;
  canConfirmScope: boolean;
  canCreateMcm: boolean;
  canSkipRelease: boolean;
  meituanEnabled: boolean;
  busyId: string | null;
  botName: string;
  projects: ReadonlyArray<{ id: ProjectId; title: string }>;
  todoText: string;
  todoImages: BotHandoffImagesController;
  supportsImages: boolean;
  effectiveProjectId: ProjectId | null;
  showComposer: boolean;
  onSelectProject: (id: ProjectId) => void;
  onTodoText: (text: string) => void;
  onCreateTodo: () => void;
  onChangeTodo: (item: WorkItemSummary, action: "complete" | "reopen" | "archive") => void;
  onOpen: (item: WorkItemSummary) => void;
  onOpenIssue: (delivery: BotLedgerDelivery) => void;
  onHandOff: (item: WorkItemSummary) => void;
  onResearch: (issue: LedgerIssue) => void;
  onViewIssue: (issue: LedgerIssue) => void;
  onStart: (issue: LedgerIssue) => void;
  onMove: (item: WorkItemSummary, status: "todo" | "in_progress") => void;
  searching: boolean;
  todoInput: React.RefObject<HTMLTextAreaElement | null>;
  onConfirmScope: (delivery: BotLedgerDelivery) => void;
  onRefresh: (item: WorkItemSummary) => void;
  onCreateMcm: (delivery: BotLedgerDelivery) => void;
  onSkipRelease: (delivery: BotLedgerDelivery) => void;
};

function More({ children }: { children: ReactNode }) {
  const gt = useGT();
  return (
    <Menu>
      <MenuTrigger
        render={<Button variant="ghost-muted" size="icon-xs" aria-label={gt`More actions`} />}
      >
        <EllipsisIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end">{children}</MenuPopup>
    </Menu>
  );
}

function TodoComposer({
  board,
  busyId,
  canCreate,
  effectiveProjectId,
  onCreateTodo,
  onSelectProject,
  onTodoText,
  projects,
  todoInput,
  todoText,
  todoImages,
  supportsImages,
}: Props) {
  const gt = useGT();
  const disabled = !canCreate || effectiveProjectId === null;
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-2",
        board
          ? "rounded-lg border border-input bg-background p-2 transition-shadow focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/24 focus-within:ring-inset"
          : "border-b border-border/70 bg-muted/25 p-3",
      )}
    >
      <div className={cn("min-w-0 space-y-2", board ? "basis-full" : "min-w-36 flex-1")}>
        <Textarea
          ref={todoInput}
          size="sm"
          rows={2}
          unstyled={board}
          className="**:[textarea]:resize-none"
          aria-label={gt`Add a personal todo`}
          placeholder={
            effectiveProjectId === null
              ? gt`Add a project to create a todo`
              : supportsImages
                ? gt`Add a todo or paste an image`
                : gt`Add a personal todo`
          }
          disabled={disabled || busyId === "new-todo"}
          maxLength={16000}
          value={todoText}
          onPaste={(event) => {
            if (supportsImages) todoImages.handlePaste(event);
            else if (
              Array.from(event.clipboardData.files).some((file) => file.type.startsWith("image/"))
            )
              toastManager.add({
                type: "error",
                title: gt`This environment does not support todo images.`,
              });
          }}
          onChange={(event) => onTodoText(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.nativeEvent.isComposing ||
              !(event.ctrlKey || event.metaKey)
            )
              return;
            event.preventDefault();
            if (!event.repeat) onCreateTodo();
          }}
        />
        <BotHandoffImageStrip
          images={todoImages.images}
          preparingCount={todoImages.preparingCount}
          onRemove={todoImages.removeImage}
          disabled={busyId === "new-todo"}
        />
      </div>
      {projects.length > 1 ? (
        <div className={board ? "min-w-0 flex-1" : "w-40 max-w-full"}>
          <Select
            value={effectiveProjectId}
            items={projects.map((project) => ({ value: project.id, label: project.title }))}
            onValueChange={(value) => {
              if (value) onSelectProject(value);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Todo project`} className="min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {projects.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  <span data-privacy="project">{project.title}</span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}
      <Button
        variant={board ? "ghost" : "outline"}
        aria-label={gt`Add`}
        size={board ? "icon-sm" : "sm"}
        disabled={
          disabled ||
          busyId !== null ||
          todoImages.preparingCount > 0 ||
          (!todoText.trim() && !todoImages.images.length)
        }
        title={gt`Add todo (Ctrl or ⌘ + Enter)`}
        onClick={onCreateTodo}
      >
        {busyId === "new-todo" ? <Spinner size="xs" /> : <PlusIcon aria-hidden />}
        {board ? null : gt`Add`}
      </Button>
    </div>
  );
}

function canFinish(p: Props, item: WorkItemSummary) {
  return (
    p.canComplete &&
    item.executionCount === 0 &&
    !workItemVerificationActive(item) &&
    item.status !== "in_review" &&
    !item.archived &&
    item.status !== "done" &&
    !item.issue &&
    !item.deliverySummary
  );
}

function mayStart(p: Props, issue: LedgerIssue) {
  const ref = parseBranchIssueUrl(issue.issue.url);
  return p.canStart && ref?.provider === issue.provider;
}

function dropTarget(entry: LedgerEntry, column: LedgerColumn, p: Props): LedgerColumn | null {
  if (p.busyId !== null) return null;
  if (entry.kind === "issue")
    return column === "pending" && mayStart(p, entry.issue) ? "delivery" : null;
  if (entry.kind === "delivery") {
    if (workItemBlockedByVerification(entry.delivery.item)) return null;
    if (column === "pending") return p.canCreate ? "delivery" : null;
    return p.canCreate && entry.delivery.item.canDeferDelivery ? "pending" : "closed";
  }
  const { item } = entry;
  if (column === "closed" && !item.issue && !item.deliverySummary && p.canCreate) return "todo";
  return canFinish(p, item) ? "closed" : null;
}

function TaskTitle({ title, onOpen }: { title: string; onOpen: () => void }) {
  return (
    <button
      type="button"
      className="line-clamp-3 min-w-0 cursor-pointer text-foreground rounded-sm text-left text-sm leading-snug font-medium wrap-anywhere text-balance outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={onOpen}
    >
      <span data-privacy="title">{title}</span>
    </button>
  );
}

function ProjectName({ name }: { name: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <FolderIcon aria-hidden className="size-3.5 shrink-0" />
      <span data-privacy="project" className="truncate">
        {name}
      </span>
    </span>
  );
}

function Source({ provider, id }: { provider: LedgerIssue["provider"]; id: string }) {
  const { Icon } = issueTrackerPresentation(provider);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span>{requirementTrackerLabel[provider]}</span>
      <span className="truncate font-mono" data-privacy="title">
        {/^\d+$/.test(id) ? `#${id}` : id}
      </span>
    </span>
  );
}

function IssueRow({
  issue,
  closed,
  p,
  project,
  time,
}: {
  issue: LedgerIssue;
  closed: boolean;
  p: Props;
  project: string;
  time: string;
}) {
  const gt = useGT();
  const start = !closed && mayStart(p, issue);
  const source = <Source provider={issue.provider} id={issue.issue.displayKey ?? issue.issue.id} />;
  const menu = (
    <More>
      <MenuItem onClick={() => p.onViewIssue(issue)}>
        <ExternalLinkIcon />
        {gt`View issue`}
      </MenuItem>
      <MenuItem onClick={() => p.onResearch(issue)}>
        <BotIcon />
        {gt`Ask ${{ name: p.botName }} to research`}
      </MenuItem>
    </More>
  );
  return (
    <>
      {p.board ? (
        <div className="flex items-center justify-between gap-1">
          {source}
          {menu}
        </div>
      ) : null}
      <div className="min-w-0 flex-1 space-y-1.5">
        <TaskTitle title={issue.title} onOpen={() => p.onViewIssue(issue)} />
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {p.board ? null : source}
          <ProjectName name={project} />
          {p.board ? null : time}
        </div>
      </div>
      <div
        className={cn(
          "flex flex-wrap items-center gap-1",
          p.board && "justify-between border-t border-border/60 pt-1.5",
        )}
      >
        {p.board ? <span>{time}</span> : null}
        {start ? (
          <Button
            size="xs"
            variant={p.board ? "ghost" : "outline"}
            disabled={p.busyId !== null}
            onClick={() => p.onStart(issue)}
          >
            {gt`Start delivery`}
            <ArrowRightIcon aria-hidden />
          </Button>
        ) : (
          <Button
            variant="ghost-muted"
            size="xs"
            onClick={() => p.onViewIssue(issue)}
          >{gt`View issue`}</Button>
        )}
        {p.board ? null : menu}
      </div>
    </>
  );
}

function TaskRow({
  p,
  item,
  closed,
  project,
  time,
}: {
  p: Props;
  item: WorkItemSummary;
  closed: boolean;
  project: string;
  time: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const verifying = workItemVerificationActive(item);
  const blockedByVerification = workItemBlockedByVerification(item);
  const vBadge =
    p.showVerifiedRuns && item.verification ? verificationBadge(item.verification) : null;

  const description =
    !item.issue && item.description
      ? markdownTextPreview(item.description, { escapeHtml: true })
      : null;
  const status = botLedgerItemDisplayStatus(item);
  const archived = item.archived;
  const canRestore = p.canCreate && (archived || (!item.issue && !item.deliverySummary));
  const hand = gt`Hand to ${{ name: p.botName }}`;
  const title = <TaskTitle title={item.title} onOpen={() => p.onOpen(item)} />;
  const label = <ProjectName name={project} />;
  const marker = item.issue ? <Source provider={item.issue.provider} id={item.issue.id} /> : label;
  const more = (
    <More>
      <MenuItem onClick={() => p.onOpen(item)}>{gt`View details`}</MenuItem>
      {p.canCreate && !closed ? (
        <MenuItem
          disabled={p.busyId !== null || item.activeExecutionCount > 0 || verifying}
          onClick={() => p.onChangeTodo(item, "archive")}
        >
          <ArchiveIcon />
          {gt`Archive`}
        </MenuItem>
      ) : null}
    </More>
  );
  const state =
    status === "done"
      ? gt({ context: "completed column" })`Done`
      : status === "archived"
        ? gt`Archived`
        : status === "in_progress"
          ? gt`In progress`
          : status === "in_review"
            ? gt`In review`
            : gt`To do`;
  return (
    <>
      {p.board ? (
        <div className="flex items-center justify-between gap-1">
          {marker}
          {more}
        </div>
      ) : null}
      <div className="min-w-0 flex-1 space-y-1">
        {closed ? (
          <button
            type="button"
            className="flex w-full min-w-0 cursor-pointer flex-wrap items-center gap-2 rounded-md text-left text-foreground outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => p.onOpen(item)}
          >
            <span
              data-privacy="title"
              className="line-clamp-2 min-w-0 flex-auto text-sm font-medium wrap-anywhere"
            >
              {item.title}
            </span>
            {!p.board ? marker : null}
            {item.deliverySummary ? <DeliveryReleaseNote summary={item.deliverySummary} /> : null}
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              {archived ? (
                <ArchiveIcon className="size-3.5" />
              ) : (
                <CircleCheckIcon className="size-3.5 text-success" />
              )}
              {state}
            </span>
          </button>
        ) : (
          title
        )}
        {description ? (
          <p data-privacy="message" className="line-clamp-2 wrap-anywhere">
            {description}
          </p>
        ) : null}
        {item.imageCount ? (
          <button
            type="button"
            className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            onClick={() => p.onOpen(item)}
          >
            <ImageIcon aria-hidden className="size-3.5" />
            {gt`Images (${{ count: item.imageCount }})`}
          </button>
        ) : null}
      </div>
      <div
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-1",
          p.board && "justify-between border-t border-border/60 pt-1.5",
        )}
      >
        {closed ? (
          <>
            <span>{time}</span>
            {canRestore ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={p.busyId !== null}
                onClick={() => p.onChangeTodo(item, "reopen")}
              >{gt`Reopen`}</Button>
            ) : item.deliverySummary ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => p.onOpen(item)}
              >{gt`View details`}</Button>
            ) : null}
          </>
        ) : (
          <>
            {!p.board ? (
              <span className="max-w-36 truncate" data-privacy="project">
                {project}
              </span>
            ) : null}
            {vBadge ? (
              <Badge variant={vBadge.variant} size="sm">
                {m(vBadge.label)}
              </Badge>
            ) : null}
            {canFinish(p, item) ? (
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={p.busyId !== null}
                onClick={() => p.onChangeTodo(item, "complete")}
              >
                <CircleIcon aria-hidden />
                {gt`Complete`}
              </Button>
            ) : (
              <Badge variant="info">{state}</Badge>
            )}
            <Button
              size="xs"
              variant="ghost"
              disabled={p.busyId !== null || blockedByVerification}
              title={hand}
              aria-label={hand}
              onClick={() => p.onHandOff(item)}
            >
              <BotIcon aria-hidden />
              <span className="max-w-28 truncate">{hand}</span>
            </Button>
            {!p.board ? more : null}
          </>
        )}
      </div>
    </>
  );
}

function DeliveryMetric({
  icon: Icon,
  label,
  completed,
  total,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly completed: number;
  readonly total: number;
}) {
  return (
    <div className="flex min-w-0 flex-1 basis-24 flex-col gap-1.5">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon aria-hidden className="size-3.5 shrink-0" />
        {label}
        <span className="ml-auto font-medium tabular-nums text-foreground">
          {completed}/{total}
        </span>
      </div>
      <div aria-hidden className="h-1 overflow-hidden rounded-full bg-foreground/12">
        {total > 0 ? (
          <div
            className={cn("h-full rounded-full", completed === total ? "bg-success" : "bg-primary")}
            style={{ width: `${(completed / total) * 100}%` }}
          />
        ) : null}
      </div>
    </div>
  );
}

function DeliveryReleaseNote({ summary }: { readonly summary: DeliverySummary }) {
  const gt = useGT();
  if (summary.releaseSkipped === true) {
    return <span className="text-2xs text-muted-foreground">{gt`Release skipped`}</span>;
  }
  if (
    summary.releaseVerificationSource === "superseded_mcm" &&
    summary.supersededByPlanIds?.[0] !== undefined
  ) {
    return (
      <span className="text-2xs text-success-foreground">
        {gt`Via MCM #${{ id: summary.supersededByPlanIds[0] }}`}
      </span>
    );
  }
  if (
    summary.releaseVerificationSource === "superseded_mcm" ||
    summary.releaseVerificationSource === "plus_live_commit"
  ) {
    const sha = shortCommitSha(summary.verifiedCommitSha);
    return (
      <span className="text-2xs text-success-foreground">
        {sha !== null ? gt`Verified live (${{ sha }})` : gt`Verified live`}
      </span>
    );
  }
  return null;
}

function DeliveryRow({
  delivery,
  p,
  project,
  pending,
  time,
}: {
  delivery: BotLedgerDelivery;
  p: Props;
  project: string;
  pending: boolean;
  time: string;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const m = useMessages();
  const { item, track } = delivery;
  const blockedByVerification = workItemBlockedByVerification(item);
  const vBadge =
    p.showVerifiedRuns && item.verification ? verificationBadge(item.verification) : null;
  const summary = item.deliverySummary;
  const issue = item.issue;
  if (!summary || !issue) return null;
  const needsConfirmation = summary.progress === "needs_confirmation";
  const refreshable =
    p.canRefreshDelivery &&
    (track === "meituan" ||
      summary.error !== null ||
      summary.progress === "awaiting_release" ||
      summary.progress === "partially_released");
  const manage =
    p.meituanEnabled &&
    (item.status !== "done" ||
      (item.canManageAcceptedRelease ?? item.hasVerificationEvidence) === true) &&
    !workItemNeedsDeliveryAcceptance(item) &&
    canManageMeituanRelease(track, summary);
  const active = summary.activeMcmThreadId !== undefined;
  const skip = manage && p.canSkipRelease && p.canRefreshDelivery;
  const busy = p.busyId !== null;
  const source = <Source provider={issue.provider} id={issue.id} />;
  const menu = (
    <More>
      <MenuItem onClick={() => p.onOpen(item)}>{gt`View details`}</MenuItem>
      <MenuItem onClick={() => p.onOpenIssue(delivery)}>
        <ExternalLinkIcon />
        {gt`View issue`}
      </MenuItem>
      {refreshable ? (
        <MenuItem disabled={busy} onClick={() => p.onRefresh(item)}>
          <RefreshCwIcon />
          {gt`Refresh`}
        </MenuItem>
      ) : null}
      {skip && p.board ? (
        <MenuItem
          disabled={busy}
          onClick={() => p.onSkipRelease(delivery)}
        >{gt`Skip release & finish`}</MenuItem>
      ) : null}
      {!pending && p.canCreate && item.canDeferDelivery && !blockedByVerification ? (
        <MenuItem disabled={busy} onClick={() => p.onMove(item, "todo")}>
          <Undo2Icon />
          {gt`Move back to pending`}
        </MenuItem>
      ) : null}
    </More>
  );
  const stage = (
    <Badge
      variant={
        summary.progress === "delivery_exception"
          ? "error"
          : needsConfirmation || summary.progress === "awaiting_plan"
            ? "warning"
            : "info"
      }
    >
      {t(DELIVERY_PROGRESS_LABELS[summary.progress])}
    </Badge>
  );
  return (
    <>
      {p.board ? (
        <div className="flex items-center justify-between gap-1">
          {source}
          {menu}
        </div>
      ) : null}
      <div className="min-w-0 flex-1 space-y-1.5">
        <TaskTitle title={item.title} onOpen={() => p.onOpen(item)} />
        <div className="flex flex-wrap items-center gap-2">
          {p.board ? null : source}
          <ProjectName name={project} />
          {!p.board && !pending ? stage : null}
          {vBadge ? (
            <Badge variant={vBadge.variant} size="sm">
              {m(vBadge.label)}
            </Badge>
          ) : null}
          {summary.error ? (
            <span className="text-xs text-destructive-foreground">{gt`Needs refresh`}</span>
          ) : null}
          {track === "meituan" ? <DeliveryReleaseNote summary={summary} /> : null}
        </div>
      </div>
      {!pending && summary.requiredPullRequests > 0 ? (
        <div
          className={cn(
            "flex min-w-0 flex-wrap items-center gap-3",
            !p.board && "@[650px]/ledger:w-52 @[880px]/ledger:w-64",
          )}
        >
          <DeliveryMetric
            icon={PullRequestGlyph.merged}
            label={gt`PRs merged`}
            completed={summary.mergedPullRequests}
            total={summary.requiredPullRequests}
          />
          {track === "meituan" ? (
            summary.changedServices === 0 ? (
              <span>{gt`PR-only (no MCM)`}</span>
            ) : (
              <DeliveryMetric
                icon={ServerIcon}
                label={gt`Services released`}
                completed={summary.releasedServices}
                total={summary.changedServices}
              />
            )
          ) : null}
        </div>
      ) : null}
      <div
        className={cn(
          "flex flex-wrap items-center gap-1.5",
          p.board
            ? "justify-between border-t border-border/60 pt-2"
            : "@[650px]/ledger:max-w-[30%] @[650px]/ledger:justify-end",
        )}
      >
        {pending ? (
          <>
            <span>{time}</span>
            {p.canCreate ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={busy || blockedByVerification}
                onClick={() => p.onMove(item, "in_progress")}
              >
                {gt`Start delivery`}
                <ArrowRightIcon aria-hidden />
              </Button>
            ) : null}
          </>
        ) : (
          <>
            {p.board ? stage : null}
            {p.busyId?.startsWith(item.id) ? <Spinner size="xs" /> : null}
            {manage && (active || p.canCreateMcm) ? (
              <Button
                size="xs"
                variant={active ? "outline" : "default"}
                disabled={busy}
                onClick={() => p.onCreateMcm(delivery)}
              >
                {active ? gt`Open MCM session` : gt`Create MCM`}
              </Button>
            ) : needsConfirmation && summary.requiredPullRequests > 0 && p.canConfirmScope ? (
              <Button size="xs" disabled={busy} onClick={() => p.onConfirmScope(delivery)}>
                <CheckIcon aria-hidden />
                {gt`Confirm scope`}
              </Button>
            ) : (
              <Button size="xs" variant="ghost" onClick={() => p.onOpen(item)}>
                {gt`View details`}
                <ChevronRightIcon aria-hidden />
              </Button>
            )}
            {skip && !p.board ? (
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={busy}
                onClick={() => p.onSkipRelease(delivery)}
              >{gt`Skip release & finish`}</Button>
            ) : null}
          </>
        )}
        {!p.board ? menu : null}
      </div>
    </>
  );
}

const listOrder = ["delivery", "pending", "todo", "closed"] as const;

export function BotLedgerContent(p: Props) {
  const gt = useGT();
  const m = useMessages();
  const [folded, setFolded] = useState<Partial<Record<LedgerColumn, boolean>>>({});
  const [drag, setDrag] = useState<{ target: LedgerColumn; entry: LedgerEntry } | null>(null);
  const [active, setActive] = useState<LedgerColumn>("todo");
  const scroller = useRef<HTMLDivElement>(null);
  const labels = {
    todo: {
      title: gt`Personal todos`,
      short: gt`Todos`,
      icon: ListTodoIcon,
      color: "text-violet-500",
      empty: gt`No open todos.`,
    },
    pending: {
      title: gt`Pending requirements`,
      short: gt({ context: "pending requirements column" })`Pending`,
      icon: CircleDashedIcon,
      color: "text-amber-500",
      empty: gt`No pending requirements.`,
    },
    delivery: {
      title: gt`In delivery`,
      short: gt`In delivery`,
      icon: CircleDotIcon,
      color: "text-primary",
      empty: gt`No active deliveries.`,
    },
    closed: {
      title: gt`Closed & archived`,
      short: gt({ context: "completed column" })`Done`,
      icon: CircleCheckIcon,
      color: "text-success",
      empty: gt`Nothing closed yet.`,
    },
  };
  const order = p.board ? ledgerColumns : listOrder;
  if (p.searching && !order.some((key) => p.columns[key].length) && !p.loadingIssues)
    return (
      <p className="py-12 text-center text-sm text-muted-foreground">{gt`No matching requirements or todos.`}</p>
    );
  return (
    <>
      {p.board ? (
        <div className="grid grid-cols-4 gap-1 rounded-lg bg-foreground/5 p-1 @[960px]/ledger:hidden">
          {ledgerColumns.map((key, i) => (
            <button
              type="button"
              key={key}
              aria-pressed={key === active}
              onClick={() => {
                const el = scroller.current;
                const section = el?.children[i];
                if (el && section) {
                  el.scrollLeft +=
                    section.getBoundingClientRect().left - el.getBoundingClientRect().left;
                  setActive(key);
                }
              }}
              className="flex min-w-0 cursor-pointer items-center justify-center gap-1 rounded-md py-1.5 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:bg-background aria-pressed:font-medium aria-pressed:text-foreground aria-pressed:shadow-xs"
            >
              <span className="truncate">{labels[key].short}</span>
              <span className="tabular-nums">{p.columns[key].length}</span>
            </button>
          ))}
        </div>
      ) : null}
      <div
        ref={scroller}
        onScroll={
          p.board
            ? (event) => {
                const el = event.currentTarget;
                if (el.scrollWidth <= el.clientWidth) return;
                const step =
                  (el.children[1]?.getBoundingClientRect().left ?? 0) -
                  (el.children[0]?.getBoundingClientRect().left ?? 0);
                const index =
                  el.scrollLeft + el.clientWidth >= el.scrollWidth - 1
                    ? 3
                    : Math.round(el.scrollLeft / step);
                setActive(ledgerColumns[index] ?? "todo");
              }
            : undefined
        }
        className={
          p.board
            ? "flex min-h-0 flex-1 snap-x snap-mandatory gap-3 overflow-x-auto overscroll-x-contain pb-2 [scrollbar-width:none] @[960px]/ledger:grid @[960px]/ledger:grid-cols-4"
            : "min-h-0 flex-1 space-y-5 overflow-y-auto pb-5"
        }
      >
        {order.map((key) => {
          const { title, icon: Icon, color, empty } = labels[key];
          const entries = p.columns[key];
          const open =
            p.board ||
            !(key === "todo" ? p.todoFolded : (folded[key] ?? (key === "closed" && !p.searching)));
          const heading = (
            <>
              <Icon className={cn("size-4 shrink-0", color)} aria-hidden />
              {title}
              <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-foreground/7 px-1.5 text-xs tabular-nums text-muted-foreground">
                {entries.length}
              </span>
              {key === "pending" && p.loadingIssues ? <Spinner size="xs" /> : null}
            </>
          );
          const target = drag?.target === key;
          const composer = key === "todo" && p.showComposer;
          if (!p.board && p.searching && !entries.length) return null;
          return (
            <section
              key={key}
              aria-label={title}
              className={cn(
                "min-w-0",
                p.board &&
                  "flex w-[90%] @[540px]/ledger:w-[60%] shrink-0 snap-start flex-col gap-2 overflow-y-auto rounded-xl bg-foreground/[0.035] p-2 dark:bg-foreground/[0.055] @[960px]/ledger:w-auto @[960px]/ledger:max-w-none",
                target && "ring-2 ring-inset ring-primary",
              )}
              onDragOver={(event) => {
                if (target) event.preventDefault();
              }}
              onDrop={(event) => {
                if (!target || !drag) return;
                event.preventDefault();
                setDrag(null);
                const { entry } = drag;
                if (entry.kind === "task")
                  p.onChangeTodo(entry.item, key === "closed" ? "complete" : "reopen");
                else if (entry.kind === "issue") p.onStart(entry.issue);
                else if (key === "closed") p.onOpen(entry.delivery.item);
                else p.onMove(entry.delivery.item, key === "delivery" ? "in_progress" : "todo");
              }}
            >
              {p.board ? (
                <h2 className="flex items-center gap-2 px-1 py-1 text-sm font-medium">{heading}</h2>
              ) : (
                <h2 className="mb-2">
                  <button
                    type="button"
                    className="flex cursor-pointer items-center gap-2 rounded-md p-1 text-sm font-semibold outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    aria-expanded={open}
                    onClick={() =>
                      key === "todo" ? p.setTodoFolded(open) : setFolded({ ...folded, [key]: open })
                    }
                  >
                    {open ? (
                      <ChevronDownIcon className="size-4" />
                    ) : (
                      <ChevronRightIcon className="size-4" />
                    )}
                    {heading}
                  </button>
                </h2>
              )}
              {open ? (
                <div
                  className={
                    p.board
                      ? "space-y-2"
                      : "divide-y divide-border/70 rounded-xl border border-border bg-card"
                  }
                >
                  {entries.map((entry) => {
                    const item = ledgerRecord(entry);
                    const time = formatRelativeTimeLabel(item.updatedAt, p.nowMs, m);
                    const project = p.projectNames.get(item.projectId) ?? gt`No project`;
                    const dest = p.board ? dropTarget(entry, key, p) : null;
                    return (
                      <article
                        key={ledgerEntryKey(entry)}
                        draggable={dest !== null}
                        onDragStart={(event) => {
                          if (!dest) return;
                          event.dataTransfer.effectAllowed = "move";
                          event.dataTransfer.setData(
                            "application/x-t3-ledger",
                            ledgerEntryKey(entry),
                          );
                          setDrag({ entry, target: dest });
                        }}
                        onDragEnd={() => setDrag(null)}
                        className={cn(
                          "flex min-w-0 flex-col gap-2 p-3 text-xs text-muted-foreground",
                          p.board
                            ? "rounded-lg border border-border bg-card shadow-2xs"
                            : "hover:bg-muted/25 @[650px]/ledger:flex-row @[650px]/ledger:items-center @[650px]/ledger:gap-4 @[650px]/ledger:px-4",
                          dest && "cursor-grab active:cursor-grabbing",
                        )}
                      >
                        {entry.kind === "task" ? (
                          <TaskRow
                            item={entry.item}
                            p={p}
                            closed={key === "closed"}
                            project={project}
                            time={time}
                          />
                        ) : entry.kind === "delivery" ? (
                          <DeliveryRow
                            p={p}
                            delivery={entry.delivery}
                            pending={key === "pending"}
                            project={project}
                            time={time}
                          />
                        ) : (
                          <IssueRow
                            issue={entry.issue}
                            closed={key === "closed"}
                            p={p}
                            project={project}
                            time={time}
                          />
                        )}
                      </article>
                    );
                  })}
                  {composer ? <TodoComposer {...p} /> : null}
                  {!entries.length && !composer && !(key === "pending" && p.loadingIssues) ? (
                    <p
                      className={cn(
                        "px-3 py-5 text-center text-xs text-muted-foreground",
                        p.board && "rounded-lg border border-dashed",
                      )}
                    >
                      {empty}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </section>
          );
        })}
      </div>
    </>
  );
}
