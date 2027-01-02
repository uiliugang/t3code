import type { MenuAction } from "@react-native-menu/menu";
import {
  formatBotBriefPlainText,
  isBotLatestMessageRecent,
  resolveBotUpdateTakeaway,
  type ScopedBotRouterInboxItem,
  type ScopedBotRouterUpdateGroup,
} from "@t3tools/client-runtime/bot-inbox";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type BotRouterInboxRecentMessage,
  type BotRouterOverviewSnapshot,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Image, Pressable, ScrollView, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import {
  pickComposerImages,
  removePersistedComposerAttachmentFile,
  type DraftComposerImageAttachment,
} from "../../lib/composerImages";
import { loadResizeImageAttachments } from "../../state/preferences";
import {
  clearBotQuickInvokeDraft,
  pruneExpiredBotQuickInvokeDrafts,
  setBotQuickInvokeDraft,
  useBotQuickInvokeDraft,
} from "../../state/botQuickInvokeDrafts";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  appendComposerDraftAttachments,
  appendComposerDraftText,
  getComposerDraftSnapshot,
} from "../../state/use-composer-drafts";
import { BotInboxCard, BotSettledReceiptRow } from "./BotInboxCard";
import type { BotPetVisualState } from "./BotPetIcon";
import {
  DEFAULT_BOT_NAME_MSG,
  formatMobileCompactAge,
  localizedBotName,
  type ActiveBotTarget,
  type MobileBriefActiveThreadRow,
  type MobileBriefThreadStatus,
} from "./bot.logic";
import type {
  MobileMultiEnvBotInboxActions,
  MobileMultiEnvBotSettledReceipt,
} from "./useMobileMultiEnvBotInboxActions";

const MAX_MOBILE_VISIBLE_UPDATES = 4;

const BRIEF_THREAD_DOT: Readonly<Record<MobileBriefThreadStatus, string>> = {
  attention: "bg-warning-foreground",
  failed: "bg-danger-foreground",
  running: "bg-adaptive-emerald-600-400",
  idle: "bg-foreground-muted/45",
};

export const BRIEF_PET_DOT: Readonly<Record<BotPetVisualState, string>> = {
  offline: "bg-foreground-muted/35",
  stuck: "bg-danger-foreground",
  attention: "bg-warning-foreground",
  working: "bg-adaptive-emerald-600-400",
  idle: "bg-foreground-muted/45",
  celebrate: "bg-adaptive-emerald-600-400",
};

export function resolveBotBriefPetVisualState(input: {
  readonly hasVisibleTargets: boolean;
  readonly hasDanger: boolean;
  readonly pendingCount: number;
  readonly activeThreads: ReadonlyArray<MobileBriefActiveThreadRow>;
}): BotPetVisualState {
  if (!input.hasVisibleTargets) return "offline";
  if (input.hasDanger || input.activeThreads.some((row) => row.status === "failed")) {
    return "stuck";
  }
  if (input.pendingCount > 0 || input.activeThreads.some((row) => row.status === "attention")) {
    return "attention";
  }
  if (input.activeThreads.some((row) => row.status === "running")) {
    return "working";
  }
  return "idle";
}

function BriefCollapsibleSection(props: {
  readonly indexLabel?: string | undefined;
  readonly title: string;
  readonly count?: number | undefined;
  readonly tone?: "danger" | "warning" | "neutral" | undefined;
  readonly collapsed: boolean;
  readonly onToggle: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <View className="border-t border-border-subtle pt-4">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.title}
        accessibilityState={{ expanded: !props.collapsed }}
        onPress={props.onToggle}
        className="min-h-10 flex-row items-center justify-between gap-2 active:opacity-70"
      >
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          {props.indexLabel !== undefined ? (
            <Text className="shrink-0 font-mono text-xs tabular-nums text-foreground-muted">
              {props.indexLabel}
            </Text>
          ) : null}
          <Text numberOfLines={1} className="shrink text-sm font-t3-semibold text-foreground">
            {props.title}
          </Text>
          {props.count !== undefined && props.count > 0 ? (
            <Text
              className={cn(
                "shrink-0 rounded-full px-1.5 py-0.5 text-2xs font-t3-semibold tabular-nums",
                props.tone === "danger"
                  ? "bg-danger/15 text-danger-foreground"
                  : props.tone === "warning"
                    ? "bg-warning/20 text-warning-foreground"
                    : "bg-subtle-strong text-foreground-muted",
              )}
            >
              {props.count}
            </Text>
          ) : null}
        </View>
        <SymbolView
          name={props.collapsed ? "chevron.right" : "chevron.down"}
          size={12}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      </Pressable>
      {!props.collapsed ? <View className="pt-2">{props.children}</View> : null}
    </View>
  );
}

export interface BotBriefContentProps {
  readonly visibleTargets: ReadonlyArray<ActiveBotTarget>;
  readonly showEnvironmentMeta: boolean;
  readonly needsYou: ReadonlyArray<ScopedBotRouterInboxItem>;
  readonly settledReceipts: ReadonlyArray<MobileMultiEnvBotSettledReceipt>;
  readonly updates: ReadonlyArray<ScopedBotRouterUpdateGroup>;
  readonly inbox: MobileMultiEnvBotInboxActions;
  readonly activeThreads: ReadonlyArray<MobileBriefActiveThreadRow>;
  readonly dispatchTarget: ActiveBotTarget | null;
  readonly overviewsByEnv?:
    | ReadonlyMap<EnvironmentId, BotRouterOverviewSnapshot | null>
    | undefined;
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
  readonly onOpenSupervision?:
    | ((environmentId: EnvironmentId, botName: string) => void)
    | undefined;
  readonly onOpenChat?: ((environmentId: EnvironmentId) => void) | undefined;
  readonly onSelectFilterEnvironment?: ((environmentId: EnvironmentId) => void) | undefined;
}

function MobileLatestBriefingCard(props: {
  readonly botName: string;
  readonly message: BotRouterInboxRecentMessage;
  readonly onOpenChat?: (() => void) | undefined;
}) {
  const gt = useGT();
  const formattedText = formatBotBriefPlainText(props.message.text);
  if (formattedText === "") return null;
  const age = props.message.createdAt ? formatMobileCompactAge(props.message.createdAt) : "";
  return (
    <View className="gap-1.5 border-l-2 border-border pl-3 py-0.5">
      <View className="flex-row items-center justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
          <Text numberOfLines={1} className="shrink text-xs font-t3-medium text-foreground-muted">
            {gt`Latest from ${{ name: props.botName }}`}
          </Text>
          {age !== "" ? (
            <Text className="shrink-0 text-2xs tabular-nums text-foreground-muted/75">{age}</Text>
          ) : null}
        </View>
        {props.onOpenChat !== undefined ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Continue chat`}
            onPress={props.onOpenChat}
            hitSlop={6}
            className="shrink-0 active:opacity-70"
          >
            <Text className="text-xs font-t3-medium text-foreground">{gt`Continue chat`}</Text>
          </Pressable>
        ) : null}
      </View>
      <Text data-privacy="message" numberOfLines={4} className="text-sm leading-5 text-foreground">
        {formattedText}
      </Text>
    </View>
  );
}

function MobileUpdatesList(props: {
  readonly updates: ReadonlyArray<ScopedBotRouterUpdateGroup>;
  readonly inbox: MobileMultiEnvBotInboxActions;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expandedDetailKeys, setExpandedDetailKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  if (props.updates.length === 0) return null;
  const visibleUpdates = props.expanded
    ? props.updates
    : props.updates.slice(0, MAX_MOBILE_VISIBLE_UPDATES);
  const hiddenCount = Math.max(0, props.updates.length - visibleUpdates.length);
  const toggleDetail = (key: string) => {
    setExpandedDetailKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <View className="gap-1">
      {visibleUpdates.map((scopedGroup) => {
        const busy = props.inbox.busyGroupKeys.has(scopedGroup.key);
        const canDismiss = props.inbox.permissionsFor(scopedGroup.environmentId).canDismiss;
        const takeaway = resolveBotUpdateTakeaway(scopedGroup.group, m);
        const first = scopedGroup.group.items[0];
        const formattedDetail =
          first?.kind === "briefing" && first.detail ? formatBotBriefPlainText(first.detail) : "";
        const hasExtraDetail = formattedDetail !== "" && formattedDetail !== takeaway;
        const detailExpanded = expandedDetailKeys.has(scopedGroup.key);
        const targetThreadId = scopedGroup.group.targetThreadId;
        const age = formatMobileCompactAge(scopedGroup.group.latestCreatedAt);
        return (
          <View
            key={scopedGroup.key}
            className="flex-row items-start gap-2 border-b border-border-subtle py-2.5"
          >
            <View className="min-w-0 flex-1 gap-1">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={scopedGroup.group.targetTitle}
                disabled={targetThreadId === null}
                onPress={() => {
                  if (targetThreadId !== null) {
                    props.onOpenThread(targetThreadId, scopedGroup.environmentId);
                  }
                }}
                className="min-w-0 gap-1 active:opacity-70"
              >
                <View className="flex-row items-center gap-2">
                  <Text
                    data-privacy="title"
                    className="min-w-0 flex-1 text-sm font-t3-medium text-foreground"
                    numberOfLines={1}
                  >
                    {scopedGroup.group.targetTitle}
                  </Text>
                  {age !== "" ? (
                    <Text className="shrink-0 text-2xs tabular-nums text-foreground-muted/75">
                      {age}
                    </Text>
                  ) : null}
                </View>
                {takeaway !== "" ? (
                  <Text
                    data-privacy="message"
                    className="text-xs leading-4 text-foreground-muted"
                    numberOfLines={3}
                  >
                    {takeaway}
                  </Text>
                ) : null}
              </Pressable>
              {hasExtraDetail ? (
                <View className="gap-1">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: detailExpanded }}
                    onPress={() => toggleDetail(scopedGroup.key)}
                    hitSlop={6}
                    className="flex-row items-center gap-1 self-start active:opacity-70"
                  >
                    <SymbolView
                      name={detailExpanded ? "chevron.down" : "chevron.right"}
                      size={10}
                      tintColorClassName="accent-foreground-muted"
                      type="monochrome"
                    />
                    <Text className="text-2xs font-t3-medium text-foreground-muted">
                      {detailExpanded ? gt`Hide details` : gt`Details`}
                    </Text>
                  </Pressable>
                  {detailExpanded ? (
                    <Text
                      data-privacy="message"
                      className="text-xs leading-4 text-foreground-muted"
                    >
                      {formattedDetail}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>
            {canDismiss ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Dismiss update`}
                disabled={busy}
                onPress={() => void props.inbox.dismissGroup(scopedGroup)}
                hitSlop={6}
                className="size-8 items-center justify-center rounded-lg active:bg-subtle"
              >
                {busy ? (
                  <AppActivityIndicator size="small" />
                ) : (
                  <SymbolView
                    name="xmark"
                    size={12}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                )}
              </Pressable>
            ) : null}
          </View>
        );
      })}
      {hiddenCount > 0 || (props.expanded && props.updates.length > MAX_MOBILE_VISIBLE_UPDATES) ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: props.expanded }}
          onPress={props.onToggleExpanded}
          className="min-h-9 flex-row items-center gap-1.5 active:opacity-70"
        >
          <SymbolView
            name={props.expanded ? "chevron.down" : "chevron.right"}
            size={12}
            tintColorClassName="accent-foreground-muted"
            type="monochrome"
          />
          <Text className="text-xs font-t3-medium text-foreground-muted">
            {props.expanded
              ? gt`Show fewer updates`
              : gt`Show ${{ count: hiddenCount }} more updates`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function MobileMachineSectionHeader(props: {
  readonly target: ActiveBotTarget;
  readonly dotClass: string;
  readonly metaText: string;
  readonly collapsed?: boolean | undefined;
  readonly onToggleCollapsed?: (() => void) | undefined;
  readonly onSolo?: (() => void) | undefined;
  readonly onOpenChat?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <View className="min-h-10 flex-row items-center justify-between gap-2 pb-1">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.target.label}
        accessibilityState={
          props.onToggleCollapsed !== undefined ? { expanded: !props.collapsed } : undefined
        }
        disabled={props.onToggleCollapsed === undefined}
        onPress={props.onToggleCollapsed}
        className="min-w-0 flex-1 flex-row items-center gap-1.5 active:opacity-70"
      >
        <View className={cn("size-2 shrink-0 rounded-full", props.dotClass)} />
        <EnvironmentMachineSymbol
          kind={props.target.machineKind ?? "server"}
          size={13}
          tintColorClassName="text-foreground-muted"
        />
        <Text
          data-privacy="project"
          numberOfLines={1}
          className="shrink text-xs font-t3-semibold text-foreground"
        >
          {props.target.label}
        </Text>
        {props.metaText !== "" ? (
          <Text numberOfLines={1} className="shrink text-2xs tabular-nums text-foreground-muted">
            {props.metaText}
          </Text>
        ) : null}
        {props.onToggleCollapsed !== undefined ? (
          <SymbolView
            name={props.collapsed ? "chevron.right" : "chevron.down"}
            size={11}
            tintColorClassName="accent-foreground-muted"
            type="monochrome"
          />
        ) : null}
      </Pressable>
      <View className="shrink-0 flex-row items-center gap-2.5">
        {props.onSolo !== undefined ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt({ context: "filter bot brief to one machine" })`Only`}
            onPress={props.onSolo}
            hitSlop={6}
            className="active:opacity-70"
          >
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {gt({ context: "filter bot brief to one machine" })`Only`}
            </Text>
          </Pressable>
        ) : null}
        {props.onOpenChat !== undefined ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt({ context: "button to open Bot chat thread" })`Chat`}
            onPress={props.onOpenChat}
            hitSlop={6}
            className="active:opacity-70"
          >
            <Text className="text-xs font-t3-medium text-foreground">
              {gt({ context: "button to open Bot chat thread" })`Chat`}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function MobileActiveThreadRow(props: {
  readonly row: MobileBriefActiveThreadRow;
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const { row } = props;
  const age = formatMobileCompactAge(row.updatedAt);
  const firstPr = row.pullRequests[0];
  const prLabel =
    row.pullRequests.length > 0 && firstPr !== undefined
      ? gt`${plural(
          { count: row.pullRequests.length },
          {
            one: part`PR #${{ number: firstPr.number }}`,
            other: part`${{ count: row.pullRequests.length }} PRs`,
          },
        )}`
      : null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={row.title}
      onPress={() => props.onOpenThread(row.threadId, row.environmentId)}
      className="min-h-12 gap-1 border-b border-border-subtle py-3 active:opacity-70"
    >
      <View className="flex-row items-center gap-2">
        <View className={cn("size-2 shrink-0 rounded-full", BRIEF_THREAD_DOT[row.status])} />
        <Text
          data-privacy="title"
          className="min-w-0 flex-1 text-sm font-t3-medium text-foreground"
          numberOfLines={1}
        >
          {row.title}
        </Text>
        {age !== "" ? (
          <Text className="shrink-0 text-2xs text-foreground-muted tabular-nums">{age}</Text>
        ) : null}
      </View>
      <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1 pl-4">
        {row.projectTitle !== null ? (
          <Text data-privacy="project" className="text-2xs text-foreground-muted" numberOfLines={1}>
            {row.projectIsScratch ? gt`No project` : row.projectTitle}
          </Text>
        ) : null}
        {row.branch !== null ? (
          <Text className="max-w-40 font-mono text-2xs text-foreground-muted" numberOfLines={1}>
            {row.branch}
          </Text>
        ) : null}
        {prLabel !== null ? (
          <Text className="rounded-md bg-subtle px-1.5 py-0.5 text-2xs text-foreground-muted">
            {prLabel}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

export function BotBriefContent(props: BotBriefContentProps) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowMinuteMs();
  const machineKindByEnvId = new Map(
    props.visibleTargets.map((target) => [target.environmentId, target.machineKind ?? "server"]),
  );
  const [expandedUpdateGroups, setExpandedUpdateGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<string>>(() => new Set());
  const toggleExpanded = (key: string) => {
    setExpandedUpdateGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const toggleCollapsed = (key: string) => {
    setCollapsedSections((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  if (props.showEnvironmentMeta && props.visibleTargets.length > 1) {
    const sections = props.visibleTargets
      .map((target) => {
        const envNeedsYou = props.needsYou.filter(
          (entry) => entry.environmentId === target.environmentId,
        );
        const envReceipts = props.settledReceipts.filter(
          (receipt) => receipt.environmentId === target.environmentId,
        );
        const envUpdates = props.updates.filter(
          (group) => group.environmentId === target.environmentId,
        );
        const envThreads = props.activeThreads.filter(
          (row) => row.environmentId === target.environmentId,
        );
        const rawLatestMessage = props.overviewsByEnv?.get(
          target.environmentId,
        )?.latestRouterMessage;
        const latestMessage =
          rawLatestMessage !== undefined && formatBotBriefPlainText(rawLatestMessage.text) !== ""
            ? rawLatestMessage
            : undefined;
        const hasRecentLatestMessage = isBotLatestMessageRecent(latestMessage, nowMs);
        const hasDanger =
          props.inbox.aggregation.byEnvironment.get(target.environmentId)?.hasDanger === true ||
          envThreads.some((row) => row.status === "failed");
        const runningCount = envThreads.filter((row) => row.status === "running").length;
        const hasContent =
          envNeedsYou.length > 0 ||
          envReceipts.length > 0 ||
          envUpdates.length > 0 ||
          envThreads.length > 0 ||
          hasRecentLatestMessage;
        const urgency = hasDanger
          ? 0
          : envNeedsYou.length > 0
            ? 1
            : envUpdates.length > 0 || runningCount > 0
              ? 2
              : hasContent
                ? 3
                : 4;
        return {
          target,
          envNeedsYou,
          envReceipts,
          envUpdates,
          envThreads,
          latestMessage,
          hasDanger,
          runningCount,
          hasContent,
          urgency,
        };
      })
      .sort((left, right) => left.urgency - right.urgency);
    const activeSections = sections.filter((section) => section.hasContent);
    const quietSections = sections.filter((section) => !section.hasContent);
    const quietCollapsed = collapsedSections.has("__quiet__");

    return (
      <View className="gap-5">
        {activeSections.length === 0 ? (
          <View className="border-t border-border-subtle pt-4">
            <Text className="text-sm text-foreground-muted">
              {gt`All caught up. Nothing needs your call right now.`}
            </Text>
          </View>
        ) : (
          activeSections.map((section) => {
            const targetBotName = localizedBotName(section.target.settings.botName, m);
            const isCollapsed = collapsedSections.has(section.target.environmentId);
            const metaParts: string[] = [];
            if (section.envNeedsYou.length > 0) {
              metaParts.push(
                gt`${plural(
                  { count: section.envNeedsYou.length },
                  {
                    one: part`${{ count: section.envNeedsYou.length }} pending`,
                    other: part`${{ count: section.envNeedsYou.length }} pending`,
                  },
                )}`,
              );
            }
            if (section.envUpdates.length > 0) {
              metaParts.push(
                gt`${plural(
                  { count: section.envUpdates.length },
                  {
                    one: part`${{ count: section.envUpdates.length }} update`,
                    other: part`${{ count: section.envUpdates.length }} updates`,
                  },
                )}`,
              );
            }
            if (section.envThreads.length > 0) {
              metaParts.push(
                gt`${plural(
                  { count: section.envThreads.length },
                  {
                    one: part`${{ count: section.envThreads.length }} active`,
                    other: part`${{ count: section.envThreads.length }} active`,
                  },
                )}`,
              );
            }
            const dotClass = section.hasDanger
              ? "bg-danger-foreground"
              : section.envNeedsYou.length > 0
                ? "bg-warning-foreground"
                : section.runningCount > 0
                  ? "bg-adaptive-emerald-600-400"
                  : "bg-foreground-muted/45";
            return (
              <View
                key={section.target.environmentId}
                className="gap-3 border-t border-border-subtle pt-4"
              >
                <MobileMachineSectionHeader
                  target={section.target}
                  dotClass={dotClass}
                  metaText={metaParts.join(" · ")}
                  collapsed={isCollapsed}
                  onToggleCollapsed={() => toggleCollapsed(section.target.environmentId)}
                  onSolo={
                    props.onSelectFilterEnvironment
                      ? () => props.onSelectFilterEnvironment?.(section.target.environmentId)
                      : undefined
                  }
                  onOpenChat={
                    props.onOpenChat
                      ? () => props.onOpenChat?.(section.target.environmentId)
                      : undefined
                  }
                />

                {!isCollapsed ? (
                  <View className="gap-3">
                    {section.latestMessage !== undefined ? (
                      <MobileLatestBriefingCard
                        botName={targetBotName}
                        message={section.latestMessage}
                        onOpenChat={
                          props.onOpenChat
                            ? () => props.onOpenChat?.(section.target.environmentId)
                            : undefined
                        }
                      />
                    ) : null}

                    {section.envNeedsYou.length > 0 ? (
                      <View>
                        {section.envNeedsYou.map((entry) => (
                          <BotInboxCard
                            key={entry.key}
                            item={entry.item}
                            inbox={props.inbox.actionsFor(entry)}
                            environmentLabel={null}
                            environmentMachineKind={machineKindByEnvId.get(entry.environmentId)}
                            onOpenThread={(threadId) =>
                              props.onOpenThread(threadId, entry.environmentId)
                            }
                          />
                        ))}
                      </View>
                    ) : null}

                    {section.envUpdates.length > 0 ? (
                      <View className="gap-1">
                        <Text className="text-xs font-t3-semibold text-foreground-muted">
                          {gt`Key updates`}
                        </Text>
                        <MobileUpdatesList
                          updates={section.envUpdates}
                          inbox={props.inbox}
                          expanded={expandedUpdateGroups.has(section.target.environmentId)}
                          onToggleExpanded={() => toggleExpanded(section.target.environmentId)}
                          onOpenThread={props.onOpenThread}
                        />
                      </View>
                    ) : null}

                    {section.envThreads.length > 0 ? (
                      <View>
                        {section.envThreads.map((row) => (
                          <MobileActiveThreadRow
                            key={row.key}
                            row={row}
                            onOpenThread={props.onOpenThread}
                          />
                        ))}
                      </View>
                    ) : null}

                    {section.envReceipts.length > 0 ? (
                      <View className="gap-1">
                        <Text className="text-xs font-t3-semibold text-foreground-muted">
                          {gt`Handled`}
                        </Text>
                        {section.envReceipts.map((receipt) => (
                          <BotSettledReceiptRow
                            key={receipt.id}
                            receipt={receipt}
                            showEnvironment={false}
                            environmentMachineKind={machineKindByEnvId.get(receipt.environmentId)}
                          />
                        ))}
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })
        )}

        {quietSections.length > 0 ? (
          <BriefCollapsibleSection
            title={gt`Standing by`}
            count={quietSections.length}
            tone="neutral"
            collapsed={quietCollapsed}
            onToggle={() => toggleCollapsed("__quiet__")}
          >
            <View>
              {quietSections.map(({ target }) => (
                <View
                  key={target.environmentId}
                  className="min-h-10 flex-row items-center justify-between gap-2 border-b border-border-subtle py-2"
                >
                  <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                    <View className="size-1.5 shrink-0 rounded-full bg-foreground-muted/35" />
                    <EnvironmentMachineSymbol
                      kind={target.machineKind ?? "server"}
                      size={12}
                      tintColorClassName="text-foreground-muted"
                    />
                    <Text
                      data-privacy="project"
                      numberOfLines={1}
                      className="shrink text-xs font-t3-medium text-foreground"
                    >
                      {target.label}
                    </Text>
                    <Text numberOfLines={1} className="shrink text-2xs text-foreground-muted">
                      {gt`Nothing waiting`}
                    </Text>
                  </View>
                  {props.onOpenChat !== undefined ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt({ context: "button to open Bot chat thread" })`Chat`}
                      onPress={() => props.onOpenChat?.(target.environmentId)}
                      hitSlop={6}
                      className="shrink-0 active:opacity-70"
                    >
                      <Text className="text-xs font-t3-medium text-foreground-muted">
                        {gt({ context: "button to open Bot chat thread" })`Chat`}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ))}
            </View>
          </BriefCollapsibleSection>
        ) : null}
      </View>
    );
  }

  const singleTarget = props.dispatchTarget ?? props.visibleTargets[0] ?? null;
  const singleBotName =
    singleTarget !== null
      ? localizedBotName(singleTarget.settings.botName, m)
      : m(DEFAULT_BOT_NAME_MSG);
  const rawSingleLatestMessage =
    singleTarget !== null
      ? props.overviewsByEnv?.get(singleTarget.environmentId)?.latestRouterMessage
      : undefined;
  const singleLatestMessage =
    rawSingleLatestMessage !== undefined &&
    formatBotBriefPlainText(rawSingleLatestMessage.text) !== ""
      ? rawSingleLatestMessage
      : undefined;
  const singleHasDanger =
    singleTarget !== null &&
    props.inbox.aggregation.byEnvironment.get(singleTarget.environmentId)?.hasDanger === true;
  const hasQuickLinks = props.dispatchTarget !== null && props.onOpenSupervision !== undefined;
  const progressIndex = props.updates.length > 0 ? "03" : "02";

  return (
    <View className="gap-5">
      {singleLatestMessage !== undefined && singleTarget !== null ? (
        <MobileLatestBriefingCard
          botName={singleBotName}
          message={singleLatestMessage}
          onOpenChat={
            props.onOpenChat ? () => props.onOpenChat?.(singleTarget.environmentId) : undefined
          }
        />
      ) : null}

      <BriefCollapsibleSection
        indexLabel="01"
        title={gt`Needs your call now`}
        count={props.needsYou.length}
        tone={singleHasDanger ? "danger" : "warning"}
        collapsed={collapsedSections.has("decisions")}
        onToggle={() => toggleCollapsed("decisions")}
      >
        <View className="gap-3">
          {props.needsYou.length === 0 ? (
            <Text className="py-1 text-sm text-foreground-muted">
              {gt`All caught up. Nothing needs your call right now.`}
            </Text>
          ) : (
            <View>
              {props.needsYou.map((entry) => (
                <BotInboxCard
                  key={entry.key}
                  item={entry.item}
                  inbox={props.inbox.actionsFor(entry)}
                  environmentLabel={null}
                  environmentMachineKind={machineKindByEnvId.get(entry.environmentId)}
                  onOpenThread={(threadId) => props.onOpenThread(threadId, entry.environmentId)}
                />
              ))}
            </View>
          )}

          {props.settledReceipts.length > 0 ? (
            <View className="gap-1 pt-1">
              <Text className="text-xs font-t3-semibold text-foreground-muted">{gt`Handled`}</Text>
              {props.settledReceipts.map((receipt) => (
                <BotSettledReceiptRow
                  key={receipt.id}
                  receipt={receipt}
                  showEnvironment={false}
                  environmentMachineKind={machineKindByEnvId.get(receipt.environmentId)}
                />
              ))}
            </View>
          ) : null}
        </View>
      </BriefCollapsibleSection>

      {props.updates.length > 0 ? (
        <BriefCollapsibleSection
          indexLabel="02"
          title={gt`Key updates`}
          count={props.updates.length}
          tone="neutral"
          collapsed={collapsedSections.has("updates")}
          onToggle={() => toggleCollapsed("updates")}
        >
          <MobileUpdatesList
            updates={props.updates}
            inbox={props.inbox}
            expanded={expandedUpdateGroups.has("__single__")}
            onToggleExpanded={() => toggleExpanded("__single__")}
            onOpenThread={props.onOpenThread}
          />
        </BriefCollapsibleSection>
      ) : null}

      <BriefCollapsibleSection
        indexLabel={progressIndex}
        title={gt`Background progress`}
        count={props.activeThreads.length}
        tone="neutral"
        collapsed={collapsedSections.has("progress")}
        onToggle={() => toggleCollapsed("progress")}
      >
        <View className="gap-2">
          {props.activeThreads.length === 0 ? (
            <Text className="py-1 text-sm text-foreground-muted">
              {gt`No active supervised threads right now.`}
            </Text>
          ) : (
            <View>
              {props.activeThreads.map((row) => (
                <MobileActiveThreadRow key={row.key} row={row} onOpenThread={props.onOpenThread} />
              ))}
            </View>
          )}

          {hasQuickLinks && props.dispatchTarget !== null ? (
            <View className="pt-1">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Mission & supervision`}
                onPress={() =>
                  props.onOpenSupervision?.(props.dispatchTarget!.environmentId, singleBotName)
                }
                className="min-h-12 flex-row items-center justify-between gap-3 border-b border-border-subtle py-3 active:opacity-70"
              >
                <View className="flex-row items-center gap-2.5">
                  <SymbolView
                    name="checklist"
                    size={16}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                  <Text className="text-sm font-t3-medium text-foreground">
                    {gt`Mission & supervision`}
                  </Text>
                </View>
                <SymbolView
                  name="chevron.right"
                  size={12}
                  tintColorClassName="accent-foreground-muted"
                  type="monochrome"
                />
              </Pressable>
            </View>
          ) : null}
        </View>
      </BriefCollapsibleSection>
    </View>
  );
}

export interface BotQuickHandoffBarProps {
  readonly draftKey: string;
  readonly targets: ReadonlyArray<ActiveBotTarget>;
  readonly dispatchTarget: ActiveBotTarget | null;
  readonly onSelectTargetEnvironment: (environmentId: EnvironmentId) => void;
  readonly overviewsByEnv: ReadonlyMap<EnvironmentId, BotRouterOverviewSnapshot | null>;
  readonly onDispatched: (environmentId: EnvironmentId) => void;
  readonly bottomPadding: number;
  readonly surface?: "screen" | "sheet" | undefined;
  readonly showTargetPicker?: boolean | undefined;
}

async function pickQuickHandoffImages(existingCount: number): Promise<
  | {
      readonly ok: true;
      readonly images: ReadonlyArray<DraftComposerImageAttachment>;
      readonly error: string | null;
    }
  | { readonly ok: false; readonly cause: unknown }
> {
  try {
    const resizeImages = await loadResizeImageAttachments();
    const result = await pickComposerImages({
      existingCount,
      source: "library",
      resizeImages,
    });
    return { ok: true, images: result.images, error: result.error };
  } catch (cause) {
    return { ok: false, cause };
  }
}

export function BotQuickHandoffBar(props: BotQuickHandoffBarProps) {
  const gt = useGT();
  const m = useMessages();
  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });
  const draftKey = props.draftKey;
  const handoffDraft = useBotQuickInvokeDraft(draftKey);
  const [handoffImages, setHandoffImages] = useState<ReadonlyArray<DraftComposerImageAttachment>>(
    [],
  );
  const [pickingImages, setPickingImages] = useState(false);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const mountedRef = useRef(true);
  const latestDraftKeyRef = useRef(draftKey);
  const unsentImagesRef = useRef<ReadonlyArray<DraftComposerImageAttachment>>([]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks the latest migrated draftKey across async ensureBot
  useEffect(() => {
    latestDraftKeyRef.current = draftKey;
  }, [draftKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- deletes staged local image files if unmounted without handing off and prunes expired quick-invoke drafts on open
  useEffect(() => {
    mountedRef.current = true;
    pruneExpiredBotQuickInvokeDrafts();
    return () => {
      mountedRef.current = false;
      for (const image of unsentImagesRef.current) {
        if (image.fileUri) void removePersistedComposerAttachmentFile(image.fileUri);
      }
      unsentImagesRef.current = [];
    };
  }, []);

  if (props.dispatchTarget === null) return null;

  const dispatchTarget = props.dispatchTarget;
  const showTargetPicker =
    (props.showTargetPicker ?? props.targets.length > 1) && props.targets.length > 1;
  const targetMenuActions: MenuAction[] = props.targets.map((target) => ({
    id: String(target.environmentId),
    title: target.label,
    state:
      target.environmentId === dispatchTarget.environmentId ? ("on" as const) : ("off" as const),
  }));

  const handlePickImages = async () => {
    if (
      handoffBusy ||
      pickingImages ||
      handoffImages.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    ) {
      return;
    }
    setPickingImages(true);
    const picked = await pickQuickHandoffImages(handoffImages.length);
    if (!mountedRef.current) {
      if (picked.ok) {
        await Promise.all(
          picked.images.flatMap((image) =>
            image.fileUri ? [removePersistedComposerAttachmentFile(image.fileUri)] : [],
          ),
        );
      }
      return;
    }
    setPickingImages(false);
    if (!picked.ok) {
      Dialog.alert(
        gt`Could not attach image`,
        errorDisplayMessage(picked.cause, m) ?? m(msg("An error occurred.")),
      );
      return;
    }
    if (picked.images.length > 0) {
      const current = unsentImagesRef.current;
      const remaining = Math.max(0, PROVIDER_SEND_TURN_MAX_ATTACHMENTS - current.length);
      const accepted = picked.images.slice(0, remaining);
      const overflow = picked.images.slice(remaining);
      for (const extra of overflow) {
        if (extra.fileUri) void removePersistedComposerAttachmentFile(extra.fileUri);
      }
      const next = [...current, ...accepted];
      unsentImagesRef.current = next;
      setHandoffImages(next);
    }
    if (picked.error) {
      Dialog.alert(gt`Could not attach image`, picked.error);
    }
  };

  const handleRemoveImage = (imageId: string) => {
    const removed = handoffImages.find((image) => image.id === imageId);
    if (removed?.fileUri) {
      void removePersistedComposerAttachmentFile(removed.fileUri);
    }
    const next = handoffImages.filter((image) => image.id !== imageId);
    unsentImagesRef.current = next;
    setHandoffImages(next);
  };

  const canSubmit =
    (handoffDraft.trim() !== "" || handoffImages.length > 0) && !handoffBusy && !pickingImages;

  const submitHandoff = async () => {
    const submittedDraftKey = draftKey;
    const trimmed = handoffDraft.trim();
    const stagedImages = handoffImages;
    if ((trimmed === "" && stagedImages.length === 0) || handoffBusy || pickingImages) return;
    const targetEnvId = dispatchTarget.environmentId;
    let botThreadId =
      dispatchTarget.settings.botThreadId ??
      props.overviewsByEnv.get(targetEnvId)?.botThreadId ??
      null;
    if (botThreadId === null) {
      setHandoffBusy(true);
      const ensured = await ensureBot({ environmentId: targetEnvId, input: {} });
      if (!mountedRef.current) return;
      setHandoffBusy(false);
      if (ensured._tag !== "Success") {
        if (!isAtomCommandInterrupted(ensured)) {
          Dialog.alert(
            gt`Could not send task to Bot`,
            errorDisplayMessage(squashAtomCommandFailure(ensured), m) ??
              m(msg("An error occurred.")),
          );
        }
        return;
      }
      botThreadId = ensured.value.threadId;
    }
    const targetThreadDraftKey = scopedThreadKey({
      environmentId: targetEnvId,
      threadId: botThreadId,
    });
    if (trimmed !== "") {
      const existing = getComposerDraftSnapshot(targetThreadDraftKey).text;
      appendComposerDraftText(
        targetThreadDraftKey,
        existing.trim() === "" ? trimmed : `\n\n${trimmed}`,
      );
    }
    if (stagedImages.length > 0) {
      const rejected = appendComposerDraftAttachments(targetThreadDraftKey, stagedImages);
      if (rejected > 0) {
        Dialog.alert(
          gt`Too many attachments`,
          gt`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
        );
      }
    }
    unsentImagesRef.current = [];
    setHandoffImages([]);
    clearBotQuickInvokeDraft(submittedDraftKey);
    const latestDraftKey = latestDraftKeyRef.current;
    if (
      submittedDraftKey.startsWith("env:") &&
      latestDraftKey.startsWith(`thread:${submittedDraftKey.slice(4)}:`)
    ) {
      clearBotQuickInvokeDraft(latestDraftKey);
    }
    props.onDispatched(targetEnvId);
  };

  return (
    <View
      className={cn(
        "gap-2 border-t border-border-subtle px-4 pt-2.5",
        props.surface === "sheet" ? "bg-sheet" : "bg-screen",
      )}
      style={{ paddingBottom: props.bottomPadding }}
    >
      {showTargetPicker ? (
        <View className="flex-row items-center justify-between gap-2">
          <Text className="text-2xs font-t3-medium text-foreground-muted">{gt`Send to`}</Text>
          <Menu
            actions={targetMenuActions}
            onPressAction={({ nativeEvent }) => {
              const chosen = props.targets.find(
                (target) => String(target.environmentId) === nativeEvent.event,
              );
              if (chosen !== undefined) props.onSelectTargetEnvironment(chosen.environmentId);
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Switch handoff target: ${{ machine: dispatchTarget.label }}`}
              className="h-7 flex-row items-center gap-1.5 rounded-lg border border-border bg-subtle px-2.5 active:opacity-70"
            >
              <Text
                data-privacy="project"
                className="max-w-36 text-2xs font-t3-medium text-foreground"
                numberOfLines={1}
              >
                {dispatchTarget.label}
              </Text>
              <SymbolView
                name="chevron.down"
                size={10}
                tintColorClassName="accent-foreground-muted"
                type="monochrome"
              />
            </Pressable>
          </Menu>
        </View>
      ) : null}

      {handoffImages.length > 0 || pickingImages ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          className="shrink-0 grow-0"
          contentContainerClassName="flex-row items-center gap-2 py-0.5"
        >
          {handoffImages.map((image) => (
            <View
              key={image.id}
              className="relative size-12 overflow-hidden rounded-lg border border-border-subtle bg-subtle"
            >
              <Image
                source={{ uri: image.previewUri }}
                accessibilityLabel={image.name}
                style={{ width: 48, height: 48 }}
                resizeMode="cover"
                accessibilityIgnoresInvertColors
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Remove ${{ name: image.name }}`}
                disabled={handoffBusy}
                hitSlop={6}
                onPress={() => handleRemoveImage(image.id)}
                className="absolute top-0.5 right-0.5 size-5 items-center justify-center rounded-full border border-border bg-screen/90 active:opacity-70"
              >
                <SymbolView
                  name="xmark"
                  size={10}
                  tintColorClassName="accent-foreground"
                  type="monochrome"
                />
              </Pressable>
            </View>
          ))}
          {pickingImages ? (
            <View
              accessibilityLabel={gt`Preparing image`}
              className="size-12 items-center justify-center rounded-lg border border-border-subtle bg-subtle"
            >
              <AppActivityIndicator size="small" />
            </View>
          ) : null}
        </ScrollView>
      ) : null}

      <View className="flex-row items-end gap-2">
        <View className="min-w-0 flex-1 flex-row items-end gap-1 rounded-xl bg-subtle px-1 py-0.5">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Attach images`}
            disabled={
              handoffBusy ||
              pickingImages ||
              handoffImages.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS
            }
            onPress={() => void handlePickImages()}
            className={cn(
              "min-h-[44px] min-w-[44px] items-center justify-center rounded-lg active:opacity-70 android:min-h-[48px] android:min-w-[48px]",
              (handoffBusy ||
                pickingImages ||
                handoffImages.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) &&
                "opacity-40",
            )}
          >
            <SymbolView
              name="photo"
              size={18}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
          </Pressable>

          <AppTextInput
            accessibilityLabel={gt`Quick task handoff`}
            value={handoffDraft}
            onChangeText={(next) => setBotQuickInvokeDraft(draftKey, next)}
            editable={!handoffBusy}
            multiline
            scrollEnabled
            textAlignVertical="center"
            placeholder={gt`Hand off a task or attach an image for ${{ name: localizedBotName(dispatchTarget.settings.botName, m) }}…`}
            className="min-h-[44px] min-w-0 flex-1 rounded-none border-0 bg-transparent px-1 py-2 text-sm leading-5 text-foreground android:min-h-[48px]"
            style={{ maxHeight: 96 }}
          />
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt({ context: "button to send quick handoff task" })`Send`}
          accessibilityState={{ disabled: !canSubmit, busy: handoffBusy }}
          disabled={!canSubmit}
          onPress={() => void submitHandoff()}
          className="min-h-[44px] min-w-[44px] shrink-0 items-center justify-center active:opacity-75 android:min-h-[48px] android:min-w-[48px]"
        >
          <View
            className={cn(
              "size-10 items-center justify-center rounded-full",
              canSubmit ? "bg-primary" : "bg-foreground/12",
            )}
          >
            {handoffBusy ? (
              <AppActivityIndicator size="small" colorClassName="accent-foreground-muted" />
            ) : (
              <SymbolView
                name="arrow.up"
                size={18}
                tintColorClassName={
                  canSubmit ? "accent-primary-foreground" : "accent-foreground-muted"
                }
                type="monochrome"
              />
            )}
          </View>
        </Pressable>
      </View>
    </View>
  );
}
