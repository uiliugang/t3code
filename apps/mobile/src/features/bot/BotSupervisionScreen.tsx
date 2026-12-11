import { useAtomValue } from "@effect/atom-react";
import {
  BOT_ROUTER_INBOX_KIND_LABELS,
  BOT_SUPERVISION_VIEWS,
  type BotSupervisionView,
} from "@t3tools/client-runtime/bot-inbox";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type BotRouterInboxItem,
  type BotSupervisionLaneSummary,
  type BotWatchdogTargetSnapshot,
  type EnvironmentId,
  type ThreadId,
  CommandId,
} from "@t3tools/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  countMobileOpenCircuits,
  countMobileWatchdogAttention,
  formatMobileTokenUsage,
  mobileContextUsagePercent,
  mobileContractLinePreview,
  mobileWatchdogTone,
  parseMobileLaneContract,
  rankMobileInboxItems,
  rankMobileWatchdogTargets,
  withMobileBotTarget,
  type MobileWatchdogTone,
} from "./bot.logic";

const TAB_LABELS: Readonly<Record<BotSupervisionView, string | Msg>> = {
  router: msg`Router`,
  lanes: msg`Lanes`,
  watchdog: msg`Watchdog`,
};

const WATCHDOG_STATUS_LABELS: Readonly<Record<string, string | Msg>> = {
  healthy: msg`Healthy`,
  awaiting_input: msg`Awaiting input`,
  degraded: msg`Degraded`,
  stalled: msg`Stalled`,
  awaiting_confirmation: msg`Needs confirmation`,
  circuit_open: msg`Circuit open`,
  muted: msg({ context: "watchdog target muted state" })`Muted`,
};

const TONE_DOT_CLASS: Readonly<Record<MobileWatchdogTone, string>> = {
  healthy: "bg-foreground-muted/50",
  muted: "bg-foreground-muted/30",
  attention: "bg-warning",
  danger: "bg-danger",
};

function StatusDot({ tone }: { readonly tone: MobileWatchdogTone }) {
  return <View className={cn("size-2 rounded-full", TONE_DOT_CLASS[tone])} />;
}

/**
 * Pushed route form: it owns the native AppBar so the panel gets correct status-bar insets and
 * hardware back handling even when the Bot tab renders in `headerOnly` mode.
 */
export function BotSupervisionRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly botName?: string;
}>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, botName } = route.params;
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt({ context: "bot supervision dashboard" })`Supervision`}
        onBack={() => navigation.goBack()}
      />
      <ScreenContent surface="screen">
        <BotSupervisionScreen
          embedded
          environmentId={environmentId}
          botName={botName ?? ""}
          onClose={() => navigation.goBack()}
          onOpenThread={(threadId) =>
            navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }))
          }
        />
      </ScreenContent>
    </View>
  );
}

export function BotSupervisionScreen({
  environmentId,
  botName,
  onClose,
  onOpenThread,
  embedded = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly onClose: () => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  /** The route screen draws the AppBar (and its safe area), so the panel does not repeat it. */
  readonly embedded?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [tab, setTab] = useState<BotSupervisionView>("router");
  const overviewQuery = useEnvironmentQuery(
    serverEnvironment.botRouterOverview({ environmentId, input: {} }),
  );
  const watchdogQuery = useEnvironmentQuery(
    serverEnvironment.botWatchdogSnapshot({ environmentId, input: {} }),
  );
  const canAct = useAtomValue(serverEnvironment.botWatchdogAction.permissionAtom(environmentId));
  const canDismiss = useAtomValue(
    serverEnvironment.botRouterDismissInboxItem.permissionAtom(environmentId),
  );
  const runAction = useAtomCommand(serverEnvironment.botWatchdogAction, { reportFailure: false });
  const dismissItem = useAtomCommand(serverEnvironment.botRouterDismissInboxItem, {
    reportFailure: false,
  });
  const ensureLane = useAtomCommand(serverEnvironment.botLaneEnsure, { reportFailure: false });
  const canEnsureLane = useAtomValue(serverEnvironment.botLaneEnsure.permissionAtom(environmentId));
  const mutateWorkItem = useAtomCommand(serverEnvironment.mutateWorkItem, {
    reportFailure: false,
  });
  const canMutateWorkItem = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "confirm_scope" }),
  );
  const refreshDelivery = useAtomCommand(serverEnvironment.refreshWorkItemDelivery, {
    reportFailure: false,
  });
  const canRefreshDelivery = useAtomValue(
    serverEnvironment.refreshWorkItemDelivery.permissionAtom(environmentId),
  );
  const confirmIssueCreate = useAtomCommand(serverEnvironment.botRouterConfirmIssueCreate, {
    reportFailure: false,
  });
  const canConfirmIssueCreate = useAtomValue(
    serverEnvironment.botRouterConfirmIssueCreate.permissionAtom(environmentId),
  );
  const [busyId, setBusyId] = useState<string | null>(null);

  const overview = overviewQuery.data;
  const watchdog = watchdogQuery.data;
  const inboxItems = rankMobileInboxItems(overview?.inboxItems ?? []);
  const lanes = overview?.lanes ?? [];
  const targets = rankMobileWatchdogTargets(watchdog?.targets ?? []);
  const botTarget = watchdog?.botTarget ?? null;
  const allTargets = withMobileBotTarget(botTarget, targets);
  const attentionCount = countMobileWatchdogAttention(allTargets);
  const openCircuits = countMobileOpenCircuits(allTargets);

  const refresh = () => {
    overviewQuery.refresh();
    watchdogQuery.refresh();
  };

  const fail = (title: string, error: unknown) => {
    Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("An error occurred.")));
  };

  const watchdogAction = async (
    threadId: ThreadId,
    key: string,
    action: "recover_now" | "reset_circuit" | "mute" | "unmute",
    force = false,
  ) => {
    if (!canAct || busyId !== null) return;
    setBusyId(key);
    const result = await runAction({
      environmentId,
      input: {
        threadId,
        action,
        ...(force ? { force: true } : {}),
        ...(action === "mute" ? { durationMinutes: 60 } : {}),
      },
    });
    setBusyId(null);
    if (result._tag === "Success") refresh();
    else if (!isAtomCommandInterrupted(result))
      fail(gt`Watchdog action failed`, squashAtomCommandFailure(result));
  };

  const dismiss = async (item: BotRouterInboxItem) => {
    if (!canDismiss || busyId !== null) return;
    setBusyId(item.id);
    const result = await dismissItem({ environmentId, input: { itemId: item.id } });
    setBusyId(null);
    if (result._tag === "Success") refresh();
    else if (!isAtomCommandInterrupted(result))
      fail(gt`Could not dismiss`, squashAtomCommandFailure(result));
  };

  const confirmScope = async (item: BotRouterInboxItem) => {
    if (!canMutateWorkItem || busyId !== null || item.delivery === undefined) return;
    setBusyId(item.id);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "confirm_scope",
        commandId: CommandId.make(uuidv4()),
        id: item.delivery.workItemId,
        expectedVersion: item.delivery.workItemVersion,
        scopeRevision: item.delivery.scopeRevision,
      },
    });
    setBusyId(null);
    if (result._tag === "Success") refresh();
    else if (!isAtomCommandInterrupted(result))
      fail(gt`Could not confirm the delivery scope`, squashAtomCommandFailure(result));
  };

  const refreshDeliveryStatus = async (item: BotRouterInboxItem) => {
    if (!canRefreshDelivery || busyId !== null || item.delivery === undefined) return;
    setBusyId(item.id);
    const result = await refreshDelivery({
      environmentId,
      input: { id: item.delivery.workItemId },
    });
    setBusyId(null);
    if (result._tag === "Success") refresh();
    else if (!isAtomCommandInterrupted(result))
      fail(gt`Could not refresh delivery`, squashAtomCommandFailure(result));
  };

  const confirmCreate = async (item: BotRouterInboxItem) => {
    if (!canConfirmIssueCreate || busyId !== null) return;
    setBusyId(item.id);
    const result = await confirmIssueCreate({ environmentId, input: { itemId: item.id } });
    setBusyId(null);
    if (result._tag === "Success") {
      refresh();
      if (result.value.ok === false) {
        fail(
          gt`Could not create the issue`,
          new Error(result.value.message ?? "Could not create the issue."),
        );
        return;
      }
      const issueUrl = result.value.issueUrl;
      const message = result.value.message;
      if (issueUrl === null) {
        Dialog.alert(
          gt`Issue creation started`,
          message ?? gt`The issue creation session was started.`,
        );
      } else if (message !== null && message.trim() !== "") {
        Dialog.alert(gt`Issue created`, `${message}\n${issueUrl}`);
      }
      const openedThreadId = result.value.sideChatThreadId ?? result.value.threadId;
      if (openedThreadId !== null) onOpenThread(openedThreadId);
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not create the issue`, squashAtomCommandFailure(result));
  };

  const openLane = async (lane: BotSupervisionLaneSummary) => {
    if (busyId !== null) return;
    if (lane.laneExists) {
      onOpenThread(lane.laneThreadId);
      return;
    }
    if (!canEnsureLane) return;
    setBusyId(String(lane.targetThreadId));
    const result = await ensureLane({
      environmentId,
      input: { targetThreadId: lane.targetThreadId },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      refresh();
      onOpenThread(result.value.laneThreadId);
    } else if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not start supervision lane`, squashAtomCommandFailure(result));
    }
  };

  return (
    <View className="flex-1 bg-screen">
      {embedded ? null : (
        <View className="flex-row items-center gap-2 border-b border-border/60 px-4 py-3">
          <View className="min-w-0 flex-1">
            <Text className="text-base font-t3-semibold">
              {gt({ context: "bot supervision dashboard" })`Supervision`}
            </Text>
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {botName}
            </Text>
          </View>
          <Button label={gt`Close`} size="compact" tone="text" onPress={onClose} />
        </View>
      )}

      <View className="flex-row gap-1 border-b border-border/60 px-4 py-2">
        {BOT_SUPERVISION_VIEWS.map((candidate) => (
          <Pressable
            key={candidate}
            accessibilityRole="button"
            accessibilityState={{ selected: tab === candidate }}
            onPress={() => setTab(candidate)}
            className={cn(
              "min-h-9 flex-1 items-center justify-center rounded-full px-3",
              tab === candidate ? "bg-secondary" : "bg-transparent",
            )}
          >
            <Text
              className={cn(
                "text-sm",
                tab === candidate ? "font-t3-medium text-foreground" : "text-foreground-muted",
              )}
            >
              {m(TAB_LABELS[candidate])}
            </Text>
          </Pressable>
        ))}
      </View>

      <ScrollView contentContainerStyle={{ paddingBottom: 32 }}>
        {tab === "router" ? (
          <View className="px-4 pt-3">
            <View className="flex-row flex-wrap items-center gap-x-4 gap-y-1">
              <Text className="text-xs text-foreground-muted">
                {gt`Context`}{" "}
                {formatMobileTokenUsage(
                  overview?.routerContextTokens ?? null,
                  overview?.routerContextWindowTokens ?? null,
                )}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {gt`Bypassed`} {overview?.totalBypassedEventCount ?? 0}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {gt`Needs a person`} {inboxItems.length}
              </Text>
            </View>
            <View className="mt-1 h-0.5 w-40 overflow-hidden rounded-full bg-foreground-muted/15">
              <View
                className="h-full rounded-full bg-foreground/50"
                style={{
                  width: `${mobileContextUsagePercent(
                    overview?.routerContextTokens ?? null,
                    overview?.routerContextWindowTokens ?? null,
                  )}%`,
                }}
              />
            </View>

            <View className="mt-4 border-t border-border/60">
              {inboxItems.length === 0 ? (
                <Text className="py-3 text-sm text-foreground-muted">
                  {gt`Nothing needs your attention.`}
                </Text>
              ) : (
                inboxItems.map((item) => {
                  const busy = busyId === item.id;
                  const laneThreadId = item.laneThreadId;
                  const targetThreadId = item.targetThreadId;
                  return (
                    <View key={item.id} className="gap-1 border-b border-border/60 py-3">
                      <Text className="text-2xs font-t3-medium text-foreground-muted">
                        {m(BOT_ROUTER_INBOX_KIND_LABELS[item.kind])}
                      </Text>
                      <Text className="text-sm font-t3-medium" data-privacy="title">
                        {item.targetTitle}
                      </Text>
                      <Text className="text-xs text-foreground-muted" data-privacy="title">
                        {item.summary}
                      </Text>
                      <View className="mt-1 flex-row flex-wrap gap-2">
                        {targetThreadId !== null &&
                        item.kind === "watchdog_circuit_open" &&
                        canAct ? (
                          <Button
                            label={gt`Reset circuit`}
                            size="compact"
                            tone="secondary"
                            loading={busy}
                            onPress={() =>
                              void watchdogAction(targetThreadId, item.id, "reset_circuit")
                            }
                          />
                        ) : null}
                        {targetThreadId !== null &&
                        item.kind === "watchdog_confirmation" &&
                        canAct ? (
                          <Button
                            label={gt`Confirm recovery`}
                            size="compact"
                            tone="secondary"
                            loading={busy}
                            onPress={() =>
                              void watchdogAction(targetThreadId, item.id, "recover_now", true)
                            }
                          />
                        ) : null}
                        {item.kind === "delivery_attention" && item.delivery !== undefined ? (
                          <>
                            <Text className="text-2xs text-foreground-muted">
                              {item.delivery.provider === "meituan" ? gt`ONES` : gt`GitHub`}
                            </Text>
                            {item.delivery.canConfirmScope && canMutateWorkItem ? (
                              <Button
                                label={gt`Confirm scope`}
                                size="compact"
                                tone="secondary"
                                loading={busy}
                                onPress={() => void confirmScope(item)}
                              />
                            ) : null}
                            {item.delivery.canRefreshDelivery && canRefreshDelivery ? (
                              <Button
                                label={gt`Refresh delivery`}
                                size="compact"
                                tone="secondary"
                                loading={busy}
                                onPress={() => void refreshDeliveryStatus(item)}
                              />
                            ) : null}
                          </>
                        ) : null}
                        {item.kind === "issue_create_confirm" && canConfirmIssueCreate ? (
                          <Button
                            label={gt`Confirm create`}
                            size="compact"
                            tone="secondary"
                            loading={busy}
                            onPress={() => void confirmCreate(item)}
                          />
                        ) : null}
                        {laneThreadId !== null ? (
                          <Button
                            label={gt`Open lane`}
                            size="compact"
                            tone="secondary"
                            onPress={() => onOpenThread(laneThreadId)}
                          />
                        ) : null}
                        {targetThreadId !== null ? (
                          <Button
                            label={gt`Open thread`}
                            size="compact"
                            tone="secondary"
                            onPress={() => onOpenThread(targetThreadId)}
                          />
                        ) : null}
                        {canDismiss && item.kind !== "delivery_attention" ? (
                          <Button
                            label={gt`Dismiss`}
                            size="compact"
                            tone="text"
                            loading={busy}
                            onPress={() => void dismiss(item)}
                          />
                        ) : null}
                      </View>
                    </View>
                  );
                })
              )}
            </View>
          </View>
        ) : null}

        {tab === "lanes" ? (
          <View className="px-4 pt-3">
            {lanes.length === 0 ? (
              <Text className="py-3 text-sm text-foreground-muted">{gt`No active lanes.`}</Text>
            ) : (
              lanes.map((lane) => (
                <LaneSummaryRow
                  key={String(lane.targetThreadId)}
                  environmentId={environmentId}
                  lane={lane}
                  busy={busyId === String(lane.targetThreadId)}
                  canEnsureLane={canEnsureLane}
                  onOpen={() => void openLane(lane)}
                  onOpenThread={() => onOpenThread(lane.targetThreadId)}
                />
              ))
            )}
          </View>
        ) : null}

        {tab === "watchdog" ? (
          <View className="px-4 pt-3">
            <Text className="text-xs text-foreground-muted">
              {attentionCount === 1
                ? gt`1 needs attention`
                : gt`${{ count: attentionCount }} need attention`}
              {openCircuits > 0
                ? ` · ${
                    openCircuits === 1
                      ? gt`1 circuit open`
                      : gt`${{ count: openCircuits }} circuits open`
                  }`
                : ""}
            </Text>
            {botTarget !== null ? (
              <WatchdogTargetRow
                target={botTarget}
                canAct={canAct}
                busy={busyId === `bot:${botTarget.threadId}`}
                onAction={(action, force) =>
                  void watchdogAction(
                    botTarget.threadId,
                    `bot:${botTarget.threadId}`,
                    action,
                    force,
                  )
                }
              />
            ) : null}
            <View className="mt-2 border-t border-border/60">
              {targets.length === 0 ? (
                <Text className="py-3 text-sm text-foreground-muted">
                  {gt`No supervised threads yet.`}
                </Text>
              ) : (
                targets.map((target) => (
                  <WatchdogTargetRow
                    key={String(target.threadId)}
                    target={target}
                    canAct={canAct}
                    busy={busyId === `t:${target.threadId}`}
                    onAction={(action, force) =>
                      void watchdogAction(target.threadId, `t:${target.threadId}`, action, force)
                    }
                  />
                ))
              )}
            </View>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

function LaneSummaryRow({
  environmentId,
  lane,
  busy,
  canEnsureLane,
  onOpen,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly lane: BotSupervisionLaneSummary;
  readonly busy: boolean;
  readonly canEnsureLane: boolean;
  readonly onOpen: () => void;
  readonly onOpenThread: () => void;
}) {
  const gt = useGT();
  // Reading the lane contract hits the filesystem, so only fetch it once the row is expanded.
  const [showContract, setShowContract] = useState(false);
  const laneQuery = useEnvironmentQuery(
    showContract
      ? serverEnvironment.botLaneRead({
          environmentId,
          input: { threadId: lane.targetThreadId },
        })
      : null,
  );
  const contract = parseMobileLaneContract(laneQuery.data?.content ?? null);
  const goal = mobileContractLinePreview(contract.goal);
  return (
    <View className="gap-1 border-b border-border/60 py-3">
      <View className="flex-row items-center gap-2">
        <StatusDot tone={lane.laneStatus === "failed" ? "danger" : "healthy"} />
        <Text
          className="min-w-0 flex-1 text-sm font-t3-medium"
          data-privacy="title"
          numberOfLines={1}
        >
          {lane.targetTitle}
        </Text>
        <Text className="text-xs text-foreground-muted tabular-nums">
          {lane.bypassedEventCount}
        </Text>
      </View>
      {showContract ? (
        laneQuery.isPending ? (
          <Text className="text-2xs text-foreground-muted">{gt`Loading contract…`}</Text>
        ) : contract.branch !== null || goal !== null ? (
          <>
            {contract.branch !== null ? (
              <Text className="text-2xs text-foreground-muted">{contract.branch}</Text>
            ) : null}
            {goal !== null ? (
              <Text
                className="text-xs text-foreground-muted"
                data-privacy="title"
                numberOfLines={2}
              >
                {gt`Goal`}: {goal}
              </Text>
            ) : null}
          </>
        ) : (
          <Text className="text-2xs text-foreground-muted">{gt`No contract yet.`}</Text>
        )
      ) : null}
      <View className="mt-1 flex-row flex-wrap gap-2">
        <Button
          label={lane.laneExists ? gt`Open lane` : gt`Start lane`}
          size="compact"
          tone="secondary"
          loading={busy}
          disabled={!lane.laneExists && !canEnsureLane}
          onPress={onOpen}
        />
        <Button label={gt`Open thread`} size="compact" tone="text" onPress={onOpenThread} />
        <Button
          label={showContract ? gt`Hide contract` : gt`Contract`}
          size="compact"
          tone="text"
          onPress={() => setShowContract((value) => !value)}
        />
      </View>
    </View>
  );
}

function WatchdogTargetRow({
  target,
  canAct,
  busy,
  onAction,
}: {
  readonly target: BotWatchdogTargetSnapshot;
  readonly canAct: boolean;
  readonly busy: boolean;
  readonly onAction: (
    action: "recover_now" | "reset_circuit" | "mute" | "unmute",
    force?: boolean,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const tone = mobileWatchdogTone(target.healthStatus);
  const muted = target.mutedUntil !== null;
  const awaitingConfirmation = target.healthStatus === "awaiting_confirmation";
  return (
    <View className="gap-1 border-b border-border/60 py-3">
      <View className="flex-row items-center gap-2">
        <StatusDot tone={tone} />
        <Text
          className="min-w-0 flex-1 text-sm font-t3-medium"
          data-privacy="title"
          numberOfLines={1}
        >
          {target.title}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {m(WATCHDOG_STATUS_LABELS[target.healthStatus] ?? msg`Unknown`)}
        </Text>
      </View>
      <Text className="text-2xs text-foreground-muted tabular-nums">
        {gt({ context: "watchdog recovery attempts label" })`Recovery`}{" "}
        {`${target.recoveryCount}/${target.maxRecoveryAttempts}`} ·{" "}
        {target.circuitState === "open" ? gt`Circuit open` : gt`Circuit closed`}
      </Text>
      {canAct ? (
        <View className="mt-1 flex-row flex-wrap gap-2">
          <Button
            label={awaitingConfirmation ? gt`Confirm recovery` : gt`Recover now`}
            size="compact"
            tone="secondary"
            loading={busy}
            onPress={() => onAction("recover_now", awaitingConfirmation)}
          />
          {target.circuitState === "open" ? (
            <Button
              label={gt`Reset circuit`}
              size="compact"
              tone="secondary"
              loading={busy}
              onPress={() => onAction("reset_circuit")}
            />
          ) : null}
          <Button
            label={muted ? gt`Unmute` : gt`Mute`}
            size="compact"
            tone="text"
            loading={busy}
            onPress={() => onAction(muted ? "unmute" : "mute")}
          />
        </View>
      ) : null}
    </View>
  );
}
