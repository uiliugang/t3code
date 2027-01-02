import { useAtomValue } from "@effect/atom-react";
import {
  boardCircuitReasonMessage,
  boardMemberStatusMessage,
  boardWakeStatusMessage,
  extractBoardInputMentions,
  formatBoardSeq,
  parseBoardBodySegments,
} from "@t3tools/client-runtime/coordination-board-presentation";
import {
  BoardMemberHandle,
  type CoordinationBoard,
  type CoordinationBoardControlAction,
  type CoordinationBoardMember,
  type CoordinationBoardMemberStatus,
  type CoordinationBoardMessage,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, NetworkIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { coordinationBoards } from "~/state/coordinationBoards";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

const MEMBER_STATUS_DOT_CLASS: Record<CoordinationBoardMemberStatus, string> = {
  working: "bg-info",
  waiting: "bg-muted-foreground/60",
  completed: "bg-success",
  blocked_approval: "bg-destructive",
  offline: "bg-muted-foreground/30",
};

const DEFAULT_BOARD_TITLE = "coordination board";

function keyedBoardSegments(
  segments: ReturnType<typeof parseBoardBodySegments>,
): ReadonlyArray<{ readonly key: string; readonly segment: (typeof segments)[number] }> {
  const keyed: Array<{ readonly key: string; readonly segment: (typeof segments)[number] }> = [];
  let offset = 0;
  for (const segment of segments) {
    keyed.push({ key: `${segment.kind}:${offset}`, segment });
    offset += segment.kind === "text" ? segment.text.length : segment.handle.length + 1;
  }
  return keyed;
}

export interface CoordinationBoardSectionProps {
  readonly threadRef: ScopedThreadRef;
  readonly board: CoordinationBoard | null;
  readonly canOperate: boolean;
  readonly onOpenMemberThread: (threadId: ThreadId) => void;
}

function boardTitleIsDefault(title: string): boolean {
  return title.trim().toLowerCase() === DEFAULT_BOARD_TITLE;
}

export function CoordinationBoardSection(props: CoordinationBoardSectionProps) {
  if (props.board === null) return null;
  return (
    <BoardSectionContent
      key={props.board.boardId}
      threadRef={props.threadRef}
      board={props.board}
      canOperate={props.canOperate}
      onOpenMemberThread={props.onOpenMemberThread}
    />
  );
}

function BoardStatusPill({ board }: { readonly board: CoordinationBoard }) {
  const gt = useGT();
  const breakerStreak =
    board.circuitState.trippedReason === "board_rate_limit"
      ? board.circuitState.autoWakesInWindow
      : board.circuitState.pairStreakMax;
  const breakerLimit =
    board.circuitState.trippedReason === "board_rate_limit"
      ? board.circuitState.autoWakesLimit
      : board.circuitState.pairStreakLimit;
  if (board.status === "closed") {
    return (
      <span className="shrink-0 rounded-full border border-border/60 bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
        <T>Closed</T>
      </span>
    );
  }
  if (board.status === "paused") {
    return (
      <span className="shrink-0 rounded-full border border-border/60 bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
        <T>Paused</T>
      </span>
    );
  }
  if (board.circuitState.status === "open") {
    return (
      <span className="shrink-0 rounded-full border border-warning/30 bg-warning/10 px-1.5 py-0.5 text-2xs font-medium text-warning">
        {gt`Breaker open ${{ streak: breakerStreak }}/${{ limit: breakerLimit }}`}
      </span>
    );
  }
  return (
    <span className="shrink-0 rounded-full border border-border/60 bg-background/40 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
      <T>0-token sleep</T>
    </span>
  );
}

function MemberChip(props: {
  readonly member: CoordinationBoardMember;
  readonly board: CoordinationBoard;
  readonly onOpenMemberThread: (threadId: ThreadId) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { member, board } = props;
  const remote = member.environmentId !== board.hostEnvironmentId;
  const machineLabel = remote ? (member.environmentLabel ?? member.environmentId) : null;
  const provider = member.driver ?? member.providerInstanceId ?? null;
  const model = member.model?.split("/").at(-1) ?? null;
  const providerModel = [provider, model].filter((part) => part !== null).join(" / ");
  const statusLabel = m(boardMemberStatusMessage(member.status));
  const interactive = !remote;
  const content = (
    <>
      <span
        aria-hidden
        className={cn("size-1.5 shrink-0 rounded-full", MEMBER_STATUS_DOT_CLASS[member.status])}
      />
      <span className="shrink-0 font-mono text-2xs font-medium text-foreground">
        @{member.handle}
      </span>
      {member.role ? (
        <span className="min-w-0 max-w-24 truncate text-2xs text-muted-foreground">
          {member.role}
        </span>
      ) : null}
      <span className="shrink-0 text-2xs text-muted-foreground">{statusLabel}</span>
      {providerModel.length > 0 ? (
        <span className="min-w-0 truncate text-2xs text-muted-foreground">{providerModel}</span>
      ) : null}
      {machineLabel !== null ? (
        <span
          data-privacy="project"
          className="min-w-0 max-w-24 truncate rounded bg-muted px-1 text-2xs text-muted-foreground"
        >
          {machineLabel}
        </span>
      ) : null}
    </>
  );
  if (!interactive) {
    return (
      <span className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-background/40 px-2 py-1">
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={() => props.onOpenMemberThread(member.threadId)}
      aria-label={gt`Open @${{ handle: member.handle }} thread`}
      className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border/60 bg-background/40 px-2 py-1 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {content}
    </button>
  );
}

function BoardMessageRow(props: {
  readonly board: CoordinationBoard;
  readonly message: CoordinationBoardMessage;
  readonly memberHandles: ReadonlySet<string>;
  readonly canRelay: boolean;
  readonly busyRelayKey: string | null;
  readonly onRelay: (seq: number, targetHandle: BoardMemberHandle) => void;
}) {
  const m = useMessages();
  const { board, message } = props;
  const remote =
    message.authorEnvironmentId !== null && message.authorEnvironmentId !== board.hostEnvironmentId;
  const remoteLabel = remote
    ? (message.authorEnvironmentLabel ?? message.authorEnvironmentId)
    : null;
  const segments = parseBoardBodySegments(message.body, props.memberHandles);
  return (
    <li className="flex flex-col gap-1.5 border-b border-border/50 px-2.5 py-2 last:border-b-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="shrink-0 font-mono text-2xs font-medium tabular-nums text-muted-foreground">
          {formatBoardSeq(message.seq)}
        </span>
        <span className="shrink-0 font-mono text-2xs font-medium text-foreground">
          @{message.authorHandle}
        </span>
        {message.authorProvider !== null ? (
          <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-2xs text-muted-foreground">
            {message.authorProvider}
          </span>
        ) : null}
        {remoteLabel !== null ? (
          <span
            data-privacy="project"
            className="min-w-0 max-w-28 truncate rounded bg-muted px-1 py-0.5 text-2xs text-muted-foreground"
          >
            {remoteLabel}
          </span>
        ) : null}
        {message.replyToSeq !== null ? (
          <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
            ↩ {formatBoardSeq(message.replyToSeq)}
          </span>
        ) : null}
        <span className="ms-auto shrink-0 text-2xs tabular-nums text-muted-foreground">
          <RelativeTime timestamp={message.occurredAt} />
        </span>
      </div>
      <div
        data-privacy="message"
        className="whitespace-pre-wrap break-words text-xs leading-5 text-foreground"
      >
        {keyedBoardSegments(segments).map(({ key, segment }) =>
          segment.kind === "mention" ? (
            <span key={key} className="rounded bg-info/10 px-1 py-0.5 font-medium text-info">
              @{segment.handle}
            </span>
          ) : (
            <span key={key}>{segment.text}</span>
          ),
        )}
      </div>
      {message.wakes.length > 0 ? (
        <div className="flex flex-col gap-1 border-t border-border/40 pt-1.5">
          {message.wakes.map((wake, index) => {
            const wakeKey = `${message.seq}:${index}:${wake.handle}:${wake.status}`;
            return wake.status === "blocked_permission" ? (
              <div
                key={wakeKey}
                className="flex items-start justify-between gap-2 border-l-2 border-destructive bg-destructive/5 px-2 py-1.5 text-2xs text-foreground"
              >
                <span className="min-w-0 flex-1">
                  {m(boardWakeStatusMessage(wake, board.guardrails))}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={
                    !props.canRelay || props.busyRelayKey === `${message.seq}:${wake.handle}`
                  }
                  onClick={() => props.onRelay(message.seq, wake.handle)}
                >
                  <T context="coordination board wake action">Relay</T>
                </Button>
              </div>
            ) : (
              <span key={wakeKey} className="text-2xs text-muted-foreground">
                {m(boardWakeStatusMessage(wake, board.guardrails))}
              </span>
            );
          })}
        </div>
      ) : null}
    </li>
  );
}

function BoardSectionContent(props: {
  readonly threadRef: ScopedThreadRef;
  readonly board: CoordinationBoard;
  readonly canOperate: boolean;
  readonly onOpenMemberThread: (threadId: ThreadId) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { threadRef, board } = props;
  const environmentId = threadRef.environmentId;
  const canControl = useAtomValue(coordinationBoards.controlBoard.permissionAtom(environmentId));
  const canRelayPermission = useAtomValue(
    coordinationBoards.relayWake.permissionAtom(environmentId),
  );
  const canPostMessagePermission = useAtomValue(
    coordinationBoards.postMessage.permissionAtom(environmentId),
  );
  const canRelay = canRelayPermission && board.status === "active";
  const postMessage = useAtomCommand(coordinationBoards.postMessage, { reportFailure: false });
  const controlBoard = useAtomCommand(coordinationBoards.controlBoard, { reportFailure: false });
  const relayWake = useAtomCommand(coordinationBoards.relayWake, { reportFailure: false });
  const [expandedByUser, setExpandedByUser] = useState<boolean | null>(null);
  const [draft, setDraft] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [busyRelay, setBusyRelay] = useState<string | null>(null);

  const circuitOpen = board.circuitState.status === "open";
  const paused = board.status === "paused";
  const expanded = expandedByUser ?? circuitOpen;
  const activeMembers = board.members.filter((member) => member.removedAt === null);
  const activeHandles = new Set(activeMembers.map((member) => member.handle));
  const allHandles = new Set(board.members.map((member) => member.handle));
  const latestMessage = board.messages.at(-1) ?? null;
  const latestPreview = latestMessage ? latestMessage.body.replace(/\s+/g, " ").trim() : null;
  const canManageBoard = props.canOperate && canControl;
  const canPostMessage = props.canOperate && canPostMessagePermission;

  const runControl = async (action: CoordinationBoardControlAction) => {
    if (busyAction !== null) return;
    setBusyAction(action);
    const result = await controlBoard({
      environmentId,
      input: { boardId: board.boardId, action },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not update the coordination board.")),
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };

  const runRelay = async (seq: number, targetHandle: BoardMemberHandle) => {
    const key = `${seq}:${targetHandle}`;
    if (busyRelay !== null) return;
    setBusyRelay(key);
    const result = await relayWake({
      environmentId,
      input: { boardId: board.boardId, seq, targetHandle },
    });
    setBusyRelay(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not relay the blocked wake.")),
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };

  const insertMention = (handle: string) => {
    setInputError(null);
    setDraft((current) => {
      const trimmed = current.trimEnd();
      return trimmed.length === 0 ? `@${handle} ` : `${trimmed} @${handle} `;
    });
  };

  const submitInterjection = async () => {
    if (busyAction !== null) return;
    const body = draft.trim();
    if (body.length === 0) return;
    const { mentions, hasForbiddenBroadcast } = extractBoardInputMentions(body, activeHandles);
    if (hasForbiddenBroadcast) {
      setInputError(
        m(
          msg(
            "Broadcast mentions (@all, @everyone, @here) are not allowed on coordination boards.",
          ),
        ),
      );
      return;
    }
    if (mentions.length > board.guardrails.maxMentionsPerPost) {
      setInputError(
        m(
          msg`You can mention at most ${{ max: board.guardrails.maxMentionsPerPost }} members per message.`,
        ),
      );
      return;
    }
    setBusyAction("post");
    setInputError(null);
    const result = await postMessage({
      environmentId,
      input: {
        boardId: board.boardId,
        body,
        ...(mentions.length === 0
          ? {}
          : { mentions: mentions.map((handle) => BoardMemberHandle.make(handle)) }),
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      setInputError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    setDraft("");
  };

  return (
    <section data-testid="coordination-board-section" className="flex min-w-0 flex-col">
      <button
        type="button"
        data-testid="coordination-board-toggle"
        aria-expanded={expanded}
        onClick={() => setExpandedByUser(!expanded)}
        className="flex w-full cursor-pointer items-center gap-2 border-b border-border/60 bg-muted/40 px-2.5 py-2 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <NetworkIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span
          data-privacy="title"
          className="min-w-0 max-w-36 truncate text-xs font-medium text-foreground"
        >
          {boardTitleIsDefault(board.title) ? <T>Coordination Board</T> : board.title}
        </span>
        <span className="shrink-0 font-mono text-2xs font-medium tabular-nums text-muted-foreground">
          {formatBoardSeq(board.lastMessageSeq)}
        </span>
        <BoardStatusPill board={board} />
        <span
          data-privacy="message"
          className="min-w-0 flex-1 truncate text-2xs text-muted-foreground"
        >
          {latestPreview !== null && latestPreview.length > 0 ? (
            latestPreview
          ) : (
            <T>No messages yet</T>
          )}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 text-muted-foreground", expanded && "rotate-180")}
        />
      </button>

      {expanded ? (
        <div data-testid="coordination-board-timeline" className="flex flex-col">
          <div className="flex flex-wrap items-center gap-1.5 border-b border-border/50 px-2.5 py-2">
            {activeMembers.map((member) => (
              <MemberChip
                key={member.handle}
                member={member}
                board={board}
                onOpenMemberThread={props.onOpenMemberThread}
              />
            ))}
            {canManageBoard && board.status !== "closed" ? (
              <div
                data-testid="coordination-board-controls"
                className="ms-auto flex items-center gap-1"
              >
                {board.status === "active" ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busyAction !== null}
                    onClick={() => void runControl("pause")}
                  >
                    <T>Pause board</T>
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busyAction !== null}
                  onClick={() => void runControl("close")}
                >
                  <T>Close board</T>
                </Button>
              </div>
            ) : null}
          </div>

          {circuitOpen || paused ? (
            <div
              data-testid="coordination-board-breaker-banner"
              className={cn(
                "flex flex-col gap-2 border-b px-2.5 py-2",
                circuitOpen
                  ? "border-warning/30 bg-warning/10 text-warning-foreground"
                  : "border-border/60 bg-muted/50 text-foreground",
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-start gap-1.5 text-2xs">
                  <TriangleAlertIcon
                    aria-hidden
                    className={cn(
                      "mt-0.5 size-3.5 shrink-0",
                      circuitOpen ? "text-warning" : "text-muted-foreground",
                    )}
                  />
                  <span className="min-w-0">
                    {circuitOpen ? (
                      <span className="font-medium">
                        {m(boardCircuitReasonMessage(board.circuitState))}
                      </span>
                    ) : null}
                    {circuitOpen && paused ? " · " : null}
                    {paused ? (
                      <span className="font-medium">
                        <T>Board paused</T>
                      </span>
                    ) : null}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {circuitOpen ? (
                    <Button
                      size="xs"
                      variant="default"
                      disabled={!canManageBoard || busyAction !== null}
                      onClick={() => void runControl("reset_breaker")}
                    >
                      <T>Resume auto-wake</T>
                    </Button>
                  ) : null}
                  {paused ? (
                    <Button
                      size="xs"
                      variant={circuitOpen ? "outline" : "default"}
                      disabled={!canManageBoard || busyAction !== null}
                      onClick={() => void runControl("resume")}
                    >
                      <T>Resume board</T>
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}

          {board.messages.length === 0 ? (
            <p className="border-b border-border/50 px-2.5 py-3 text-center text-2xs text-muted-foreground">
              <T>No board messages yet.</T>
            </p>
          ) : (
            <ol className="flex flex-col">
              {board.messages.map((message) => (
                <BoardMessageRow
                  key={message.seq}
                  board={board}
                  message={message}
                  memberHandles={allHandles}
                  canRelay={props.canOperate && canRelay}
                  busyRelayKey={busyRelay}
                  onRelay={(seq, targetHandle) => void runRelay(seq, targetHandle)}
                />
              ))}
            </ol>
          )}

          {canPostMessage && board.status !== "closed" ? (
            <div
              data-testid="coordination-board-input"
              className="flex flex-col gap-1.5 border-t border-border/60 bg-muted/20 px-2.5 py-2"
            >
              {activeMembers.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1">
                  {activeMembers.map((member) => (
                    <button
                      key={member.handle}
                      type="button"
                      onClick={() => insertMention(member.handle)}
                      aria-label={gt`Mention @${{ handle: member.handle }}`}
                      className="cursor-pointer rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      @{member.handle}
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="flex items-center gap-1.5">
                <Input
                  value={draft}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setInputError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      void submitInterjection();
                    }
                  }}
                  placeholder={gt`Message the board`}
                  aria-label={gt`Message the board`}
                  maxLength={2000}
                  size="compact"
                  disabled={!canPostMessage || busyAction !== null}
                />
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={!canPostMessage || busyAction !== null || draft.trim().length === 0}
                  onClick={() => void submitInterjection()}
                >
                  <T>Send</T>
                </Button>
              </div>
              {inputError !== null ? (
                <p role="alert" className="text-2xs text-destructive">
                  {inputError}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
