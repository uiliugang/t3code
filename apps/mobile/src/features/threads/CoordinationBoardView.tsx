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
  AuthOrchestrationOperateScope,
  BoardMemberHandle,
  type CoordinationBoard,
  type CoordinationBoardControlAction,
  type CoordinationBoardMember,
  type CoordinationBoardMemberStatus,
  type CoordinationBoardMessage,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { cn } from "../../lib/cn";
import { coordinationBoards } from "../../state/coordinationBoards";
import { formatEnvironmentQueryError } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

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

const MEMBER_STATUS_DOT_CLASS: Record<CoordinationBoardMemberStatus, string> = {
  working: "bg-adaptive-sky-600-400",
  waiting: "bg-foreground-muted",
  completed: "bg-adaptive-emerald-600-400",
  blocked_approval: "bg-danger-foreground",
  offline: "bg-foreground-muted/40",
};

export function CoordinationBoardView(props: {
  readonly threadRef: ScopedThreadRef;
  readonly board: CoordinationBoard;
  readonly onOpenMemberThread: (threadId: ThreadId) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { threadRef, board } = props;
  const environmentId = threadRef.environmentId;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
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
  const [draft, setDraft] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [busyRelay, setBusyRelay] = useState<string | null>(null);

  const circuitOpen = board.circuitState.status === "open";
  const paused = board.status === "paused";
  const activeMembers = board.members.filter((member) => member.removedAt === null);
  const activeHandles = new Set(activeMembers.map((member) => member.handle));
  const allHandles = new Set(board.members.map((member) => member.handle));
  const canManageBoard = canOperate && canControl;
  const canPostMessage = canOperate && canPostMessagePermission;

  const runControl = async (action: CoordinationBoardControlAction) => {
    if (busyAction !== null) return;
    setBusyAction(action);
    setActionError(null);
    const result = await controlBoard({
      environmentId,
      input: { boardId: board.boardId, action },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      setActionError(formatEnvironmentQueryError(result.cause, m));
    }
  };

  const runRelay = async (seq: number, targetHandle: BoardMemberHandle) => {
    const key = `${seq}:${targetHandle}`;
    if (busyRelay !== null) return;
    setBusyRelay(key);
    setActionError(null);
    const result = await relayWake({
      environmentId,
      input: { boardId: board.boardId, seq, targetHandle },
    });
    setBusyRelay(null);
    if (result._tag === "Failure") {
      setActionError(formatEnvironmentQueryError(result.cause, m));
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
    <View className="flex-1">
      <NativeScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: 16 }}
      >
        <View className="flex-row flex-wrap gap-2 border-b border-border-subtle px-5 py-3">
          {activeMembers.map((member) => (
            <MemberPill
              key={member.handle}
              member={member}
              board={board}
              onOpenMemberThread={props.onOpenMemberThread}
            />
          ))}
        </View>

        {canManageBoard && board.status !== "closed" ? (
          <View className="flex-row flex-wrap items-center justify-end gap-2 border-b border-border-subtle px-5 py-2">
            {board.status === "active" ? (
              <Button
                label={gt`Pause board`}
                tone="secondary"
                size="compact"
                disabled={busyAction !== null}
                onPress={() => void runControl("pause")}
              />
            ) : null}
            <Button
              label={gt`Close board`}
              tone="text"
              size="compact"
              disabled={busyAction !== null}
              onPress={() => void runControl("close")}
            />
          </View>
        ) : null}

        {circuitOpen || paused ? (
          <View
            className={cn(
              "gap-2 border-b px-5 py-3",
              circuitOpen
                ? "border-warning-border bg-warning"
                : "border-border-subtle bg-grouped-card",
            )}
          >
            <View className="flex-row items-start gap-2">
              <View className="pt-0.5">
                <SymbolView
                  name="exclamationmark.triangle"
                  size={14}
                  tintColorClassName={
                    circuitOpen ? "accent-warning-foreground" : "accent-foreground-muted"
                  }
                />
              </View>
              <Text
                className={cn(
                  "min-w-0 flex-1 text-xs",
                  circuitOpen ? "text-warning-foreground" : "text-foreground",
                )}
              >
                {circuitOpen ? m(boardCircuitReasonMessage(board.circuitState)) : null}
                {circuitOpen && paused ? " · " : null}
                {paused ? m(msg("Board paused")) : null}
              </Text>
            </View>
            <View className="flex-row flex-wrap items-center gap-2">
              {circuitOpen ? (
                <Button
                  label={gt`Resume auto-wake`}
                  tone="primary"
                  size="compact"
                  disabled={!canManageBoard || busyAction !== null}
                  onPress={() => void runControl("reset_breaker")}
                />
              ) : null}
              {paused ? (
                <Button
                  label={gt`Resume board`}
                  tone={circuitOpen ? "secondary" : "primary"}
                  size="compact"
                  disabled={!canManageBoard || busyAction !== null}
                  onPress={() => void runControl("resume")}
                />
              ) : null}
            </View>
          </View>
        ) : null}

        {actionError !== null ? (
          <Text accessibilityRole="alert" className="px-5 py-2 text-xs text-danger-foreground">
            {actionError}
          </Text>
        ) : null}

        {board.messages.length === 0 ? (
          <Text className="px-5 py-6 text-center text-sm text-foreground-muted">
            <T>No board messages yet.</T>
          </Text>
        ) : (
          board.messages.map((message) => (
            <BoardMessageRow
              key={message.seq}
              board={board}
              message={message}
              memberHandles={allHandles}
              canRelay={canOperate && canRelay}
              busyRelayKey={busyRelay}
              onRelay={(seq, targetHandle) => void runRelay(seq, targetHandle)}
            />
          ))
        )}
      </NativeScrollView>

      {canPostMessage && board.status !== "closed" ? (
        <KeyboardStickyView offset={{ closed: 0, opened: Math.max(insets.bottom, 12) }}>
          <View
            className="gap-2 border-t border-border-subtle bg-sheet px-5 pt-3"
            style={{ paddingBottom: Math.max(insets.bottom, 12) }}
          >
            {activeMembers.length > 0 ? (
              <View className="flex-row flex-wrap gap-1.5">
                {activeMembers.map((member) => (
                  <Pressable
                    key={member.handle}
                    accessibilityRole="button"
                    accessibilityLabel={gt`Mention @${{ handle: member.handle }}`}
                    onPress={() => insertMention(member.handle)}
                    className="min-h-[44px] justify-center active:opacity-70"
                  >
                    <View className="rounded-full border border-border-subtle bg-grouped-card px-3 py-1">
                      <Text className="font-mono text-xs text-foreground-muted">
                        @{member.handle}
                      </Text>
                    </View>
                  </Pressable>
                ))}
              </View>
            ) : null}
            <View className="flex-row items-center gap-2">
              <AppTextInput
                className="min-h-11 flex-1"
                value={draft}
                onChangeText={(value) => {
                  setDraft(value);
                  setInputError(null);
                }}
                placeholder={gt`Message the board`}
                accessibilityLabel={gt`Message the board`}
                maxLength={2000}
                editable={canPostMessage && busyAction === null}
                returnKeyType="send"
                onSubmitEditing={() => void submitInterjection()}
              />
              <Button
                label={gt`Send`}
                tone="secondary"
                size="compact"
                disabled={!canPostMessage || busyAction !== null || draft.trim().length === 0}
                onPress={() => void submitInterjection()}
              />
            </View>
            {inputError !== null ? (
              <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
                {inputError}
              </Text>
            ) : null}
          </View>
        </KeyboardStickyView>
      ) : null}
    </View>
  );
}

function MemberPill(props: {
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
  const content = (
    <View className="max-w-full flex-row items-center gap-1.5">
      <View
        className={cn("h-2 w-2 shrink-0 rounded-full", MEMBER_STATUS_DOT_CLASS[member.status])}
      />
      <Text className="shrink-0 font-mono text-xs font-t3-medium text-foreground">
        @{member.handle}
      </Text>
      {member.role ? (
        <Text numberOfLines={1} className="max-w-[100px] text-2xs text-foreground-muted">
          {member.role}
        </Text>
      ) : null}
      <Text className="shrink-0 text-2xs text-foreground-muted">
        {m(boardMemberStatusMessage(member.status))}
      </Text>
      {providerModel.length > 0 ? (
        <Text numberOfLines={1} className="max-w-[110px] text-2xs text-foreground-muted">
          {providerModel}
        </Text>
      ) : null}
      {machineLabel !== null ? (
        <Text
          numberOfLines={1}
          className="max-w-[100px] rounded bg-grouped-card px-1.5 py-0.5 text-2xs text-foreground-muted"
        >
          {machineLabel}
        </Text>
      ) : null}
    </View>
  );
  if (remote) {
    return (
      <View className="min-h-[44px] justify-center rounded-full border border-border-subtle bg-grouped-card px-3">
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Open @${{ handle: member.handle }} thread`}
      onPress={() => props.onOpenMemberThread(member.threadId)}
      className="min-h-[44px] justify-center rounded-full border border-border-subtle bg-grouped-card px-3 active:opacity-70"
    >
      {content}
    </Pressable>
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
  const gt = useGT();
  const { board, message } = props;
  const remote =
    message.authorEnvironmentId !== null && message.authorEnvironmentId !== board.hostEnvironmentId;
  const remoteLabel = remote
    ? (message.authorEnvironmentLabel ?? message.authorEnvironmentId)
    : null;
  const segments = parseBoardBodySegments(message.body, props.memberHandles);
  return (
    <View className="gap-1.5 border-b border-border-subtle px-5 py-3">
      <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
        <Text className="font-mono text-2xs font-t3-medium tabular-nums text-foreground-muted">
          {formatBoardSeq(message.seq)}
        </Text>
        <Text className="font-mono text-2xs font-t3-medium text-foreground">
          @{message.authorHandle}
        </Text>
        {message.authorProvider !== null ? (
          <Text className="rounded bg-grouped-card px-1.5 py-0.5 text-2xs text-foreground-muted">
            {message.authorProvider}
          </Text>
        ) : null}
        {remoteLabel !== null ? (
          <Text
            numberOfLines={1}
            className="max-w-[110px] rounded bg-grouped-card px-1.5 py-0.5 text-2xs text-foreground-muted"
          >
            {remoteLabel}
          </Text>
        ) : null}
        {message.replyToSeq !== null ? (
          <Text className="font-mono text-2xs tabular-nums text-foreground-muted">
            ↩ {formatBoardSeq(message.replyToSeq)}
          </Text>
        ) : null}
        <Text className="ml-auto text-2xs tabular-nums text-foreground-muted">
          <RelativeTime timestamp={message.occurredAt} />
        </Text>
      </View>
      <Text selectable className="text-sm leading-5 text-foreground">
        {keyedBoardSegments(segments).map(({ key, segment }) =>
          segment.kind === "mention" ? (
            <Text
              key={key}
              className="rounded bg-adaptive-sky-500-a12-a16 px-1 text-adaptive-sky-700-300"
            >
              @{segment.handle}
            </Text>
          ) : (
            <Text key={key}>{segment.text}</Text>
          ),
        )}
      </Text>
      {message.wakes.length > 0 ? (
        <View className="gap-1.5 pt-1">
          {message.wakes.map((wake, index) => {
            const wakeKey = `${message.seq}:${index}:${wake.handle}:${wake.status}`;
            return wake.status === "blocked_permission" ? (
              <View
                key={wakeKey}
                className="flex-row items-start justify-between gap-2 border-l-2 border-l-danger-foreground bg-danger px-2 py-1.5"
              >
                <Text className="min-w-0 flex-1 text-xs text-danger-foreground">
                  {m(boardWakeStatusMessage(wake, board.guardrails))}
                </Text>
                <Button
                  label={gt({ context: "coordination board wake action" })`Relay`}
                  tone="secondary"
                  size="compact"
                  disabled={
                    !props.canRelay || props.busyRelayKey === `${message.seq}:${wake.handle}`
                  }
                  onPress={() => props.onRelay(message.seq, wake.handle)}
                />
              </View>
            ) : (
              <Text key={wakeKey} className="text-xs text-foreground-muted">
                {m(boardWakeStatusMessage(wake, board.guardrails))}
              </Text>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}
