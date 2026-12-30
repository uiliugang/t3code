import type { MenuAction } from "@react-native-menu/menu";
import {
  formatBotInboxSummary,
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
  type BotRouterOverviewSnapshot,
  type EnvironmentId,
  type ServerSettingsPatch,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Image, Pressable, ScrollView, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import {
  pickComposerImages,
  removePersistedComposerAttachmentFile,
  type DraftComposerImageAttachment,
} from "../../lib/composerImages";
import { loadResizeImageAttachments } from "../../state/preferences";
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

export type BotBriefTab = "decisions" | "active" | "brain";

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

function BriefTabButton(props: {
  readonly label: string;
  readonly count?: number | undefined;
  readonly selected: boolean;
  readonly tone?: "danger" | "warning" | "neutral" | undefined;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.selected }}
      onPress={props.onPress}
      className={cn(
        "min-h-[44px] flex-1 flex-row items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 android:min-h-[48px]",
        props.selected ? "border border-border-subtle bg-screen" : "active:opacity-70",
      )}
    >
      <Text
        numberOfLines={1}
        className={cn(
          "text-xs",
          props.selected
            ? "font-t3-semibold text-foreground"
            : "font-t3-medium text-foreground-muted",
        )}
      >
        {props.label}
      </Text>
      {props.count !== undefined && props.count > 0 ? (
        <Text
          className={cn(
            "rounded-full px-1.5 py-0.5 text-2xs font-t3-semibold tabular-nums",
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
    </Pressable>
  );
}

export function BotBriefSegmentedControl(props: {
  readonly activeTab: BotBriefTab;
  readonly onChangeTab: (tab: BotBriefTab) => void;
  readonly decisionsCount: number;
  readonly decisionsHasDanger?: boolean | undefined;
  readonly activeCount: number;
}) {
  const gt = useGT();
  return (
    <View
      accessibilityRole="tablist"
      className="flex-row items-center gap-1 rounded-xl bg-subtle p-1"
    >
      <BriefTabButton
        label={gt({ context: "bot brief tab for pending decisions" })`Decisions`}
        count={props.decisionsCount}
        selected={props.activeTab === "decisions"}
        tone={props.decisionsHasDanger ? "danger" : "warning"}
        onPress={() => props.onChangeTab("decisions")}
      />
      <BriefTabButton
        label={gt({ context: "bot brief tab for active supervised threads" })`Active`}
        count={props.activeCount}
        selected={props.activeTab === "active"}
        tone="neutral"
        onPress={() => props.onChangeTab("active")}
      />
      <BriefTabButton
        label={gt({ context: "bot brief tab for autonomy, memory, and settings" })`Brain`}
        selected={props.activeTab === "brain"}
        onPress={() => props.onChangeTab("brain")}
      />
    </View>
  );
}

export interface BotBriefTabBodyProps {
  readonly activeTab: BotBriefTab;
  readonly visibleTargets: ReadonlyArray<ActiveBotTarget>;
  readonly showEnvironmentMeta: boolean;
  readonly needsYou: ReadonlyArray<ScopedBotRouterInboxItem>;
  readonly settledReceipts: ReadonlyArray<MobileMultiEnvBotSettledReceipt>;
  readonly updates: ReadonlyArray<ScopedBotRouterUpdateGroup>;
  readonly inbox: MobileMultiEnvBotInboxActions;
  readonly activeThreads: ReadonlyArray<MobileBriefActiveThreadRow>;
  readonly dispatchTarget: ActiveBotTarget | null;
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
  readonly onOpenMemory: (environmentId: EnvironmentId) => void;
  readonly onOpenSettings: (environmentId: EnvironmentId) => void;
  readonly onOpenSupervision?:
    | ((environmentId: EnvironmentId, botName: string) => void)
    | undefined;
  readonly onOpenWechat?: ((environmentId: EnvironmentId) => void) | undefined;
  readonly onOpenChat?: ((environmentId: EnvironmentId) => void) | undefined;
}

export function BotBriefTabBody(props: BotBriefTabBodyProps) {
  const gt = useGT();
  const m = useMessages();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const machineKindByEnvId = new Map(
    props.visibleTargets.map((target) => [target.environmentId, target.machineKind ?? "server"]),
  );
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [toggleBusyKey, setToggleBusyKey] = useState<string | null>(null);
  const [optimisticSettings, setOptimisticSettings] = useState<
    Readonly<
      Record<
        string,
        Partial<Pick<ActiveBotTarget["settings"], "botGlobalSupervision" | "botAutoRemediate">>
      >
    >
  >({});

  const handleToggleSetting = async (
    target: ActiveBotTarget,
    key: "botGlobalSupervision" | "botAutoRemediate",
    nextValue: boolean,
  ) => {
    const busyKey = `${target.environmentId}:${key}`;
    if (
      toggleBusyKey !== null ||
      !props.inbox.permissionsFor(target.environmentId).canManageSupervision
    ) {
      return;
    }
    setToggleBusyKey(busyKey);
    setOptimisticSettings((current) => ({
      ...current,
      [target.environmentId]: { ...current[target.environmentId], [key]: nextValue },
    }));
    const patch: ServerSettingsPatch =
      key === "botGlobalSupervision"
        ? { botGlobalSupervision: nextValue }
        : { botAutoRemediate: nextValue };
    const result = await updateSettings({
      environmentId: target.environmentId,
      input: { patch },
    });
    setToggleBusyKey(null);
    setOptimisticSettings((current) => {
      const envPatch = current[target.environmentId];
      if (envPatch === undefined) return current;
      const nextEnv = { ...envPatch };
      delete nextEnv[key];
      const next = { ...current };
      if (Object.keys(nextEnv).length === 0) delete next[target.environmentId];
      else next[target.environmentId] = nextEnv;
      return next;
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not update Bot setting`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      );
    }
  };

  if (props.activeTab === "decisions") {
    return (
      <View className="gap-3">
        {props.needsYou.length === 0 ? (
          <View className="py-6">
            <Text className="text-sm text-foreground-muted">
              {gt`All caught up. Nothing needs your call right now.`}
            </Text>
          </View>
        ) : (
          <View>
            {props.needsYou.map((entry) => (
              <BotInboxCard
                key={entry.key}
                item={entry.item}
                inbox={props.inbox.actionsFor(entry)}
                environmentLabel={props.showEnvironmentMeta ? entry.environmentLabel : null}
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
                showEnvironment={props.showEnvironmentMeta}
                environmentMachineKind={machineKindByEnvId.get(receipt.environmentId)}
              />
            ))}
          </View>
        ) : null}

        {props.updates.length > 0 ? (
          <View className="border-t border-border-subtle pt-3">
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: updatesOpen }}
              onPress={() => setUpdatesOpen((value) => !value)}
              className="min-h-9 flex-row items-center gap-1.5 active:opacity-70"
            >
              <SymbolView
                name={updatesOpen ? "chevron.down" : "chevron.right"}
                size={12}
                tintColorClassName="accent-foreground-muted"
                type="monochrome"
              />
              <Text className="text-xs font-t3-medium text-foreground-muted">
                {gt`Recent updates (${{ count: props.updates.length }})`}
              </Text>
            </Pressable>
            {updatesOpen ? (
              <View className="mt-1">
                {props.updates.map((scopedGroup) => {
                  const busy = props.inbox.busyGroupKeys.has(scopedGroup.key);
                  const canDismiss = props.inbox.permissionsFor(
                    scopedGroup.environmentId,
                  ).canDismiss;
                  const first = scopedGroup.group.items[0];
                  const summary = first === undefined ? "" : formatBotInboxSummary(first, m);
                  const targetThreadId = scopedGroup.group.targetThreadId;
                  return (
                    <View
                      key={scopedGroup.key}
                      className="flex-row items-center gap-2 border-b border-border-subtle py-2.5"
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={scopedGroup.group.targetTitle}
                        disabled={targetThreadId === null}
                        onPress={() => {
                          if (targetThreadId !== null) {
                            props.onOpenThread(targetThreadId, scopedGroup.environmentId);
                          }
                        }}
                        className="min-w-0 flex-1 gap-0.5 active:opacity-70"
                      >
                        <View className="flex-row items-center gap-2">
                          <Text
                            data-privacy="title"
                            className="min-w-0 flex-1 text-xs font-t3-medium text-foreground"
                            numberOfLines={1}
                          >
                            {scopedGroup.group.targetTitle}
                          </Text>
                          {props.showEnvironmentMeta ? (
                            <Text
                              data-privacy="project"
                              className="shrink-0 text-2xs text-foreground-muted"
                              numberOfLines={1}
                            >
                              {scopedGroup.environmentLabel}
                            </Text>
                          ) : null}
                        </View>
                        {summary.trim() !== "" ? (
                          <Text
                            data-privacy="message"
                            className="text-xs text-foreground-muted"
                            numberOfLines={1}
                          >
                            {summary}
                          </Text>
                        ) : null}
                      </Pressable>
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
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }

  if (props.activeTab === "active") {
    const dispatchBotName =
      props.dispatchTarget !== null
        ? localizedBotName(props.dispatchTarget.settings.botName, m)
        : m(DEFAULT_BOT_NAME_MSG);
    const hasQuickLinks =
      props.dispatchTarget !== null &&
      (props.onOpenSupervision !== undefined || props.onOpenChat !== undefined);
    return (
      <View className="gap-3">
        {props.activeThreads.length === 0 ? (
          <View className="py-6">
            <Text className="text-sm text-foreground-muted">
              {gt`No active supervised threads right now.`}
            </Text>
          </View>
        ) : (
          <View>
            {props.activeThreads.map((row) => {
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
                  key={row.key}
                  accessibilityRole="button"
                  accessibilityLabel={row.title}
                  onPress={() => props.onOpenThread(row.threadId, row.environmentId)}
                  className="min-h-12 gap-1 border-b border-border-subtle py-3 active:opacity-70"
                >
                  <View className="flex-row items-center gap-2">
                    <View
                      className={cn("size-2 shrink-0 rounded-full", BRIEF_THREAD_DOT[row.status])}
                    />
                    <Text
                      data-privacy="title"
                      className="min-w-0 flex-1 text-sm font-t3-medium text-foreground"
                      numberOfLines={1}
                    >
                      {row.title}
                    </Text>
                    {age !== "" ? (
                      <Text className="shrink-0 text-2xs text-foreground-muted tabular-nums">
                        {age}
                      </Text>
                    ) : null}
                  </View>
                  <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1 pl-4">
                    {props.showEnvironmentMeta ? (
                      <View className="flex-row items-center gap-1 rounded-md border border-border/60 bg-secondary px-1.5 py-0.5">
                        <EnvironmentMachineSymbol
                          kind={row.environmentMachineKind}
                          size={11}
                          tintColorClassName="text-foreground-muted"
                        />
                        <Text
                          data-privacy="project"
                          className="text-2xs font-t3-medium text-foreground-muted"
                          numberOfLines={1}
                        >
                          {row.environmentLabel}
                        </Text>
                      </View>
                    ) : null}
                    {row.projectTitle !== null ? (
                      <Text
                        data-privacy="project"
                        className="text-2xs text-foreground-muted"
                        numberOfLines={1}
                      >
                        {row.projectIsScratch ? gt`No project` : row.projectTitle}
                      </Text>
                    ) : null}
                    {row.branch !== null ? (
                      <Text
                        className="max-w-40 font-mono text-2xs text-foreground-muted"
                        numberOfLines={1}
                      >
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
            })}
          </View>
        )}

        {hasQuickLinks && props.dispatchTarget !== null ? (
          <View className="border-t border-border-subtle pt-1">
            {props.onOpenSupervision !== undefined ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Mission & supervision`}
                onPress={() =>
                  props.onOpenSupervision?.(props.dispatchTarget!.environmentId, dispatchBotName)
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
            ) : null}
            {props.onOpenChat !== undefined ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Open ${{ name: dispatchBotName }} chat`}
                onPress={() => props.onOpenChat?.(props.dispatchTarget!.environmentId)}
                className="min-h-12 flex-row items-center justify-between gap-3 border-b border-border-subtle py-3 active:opacity-70"
              >
                <View className="flex-row items-center gap-2.5">
                  <SymbolView
                    name="bubble.left"
                    size={16}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                  <Text className="text-sm font-t3-medium text-foreground">
                    {gt`Open ${{ name: dispatchBotName }} chat`}
                  </Text>
                </View>
                <SymbolView
                  name="chevron.right"
                  size={12}
                  tintColorClassName="accent-foreground-muted"
                  type="monochrome"
                />
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <View className="gap-4">
      {props.visibleTargets.length === 0 ? (
        <View className="py-6">
          <Text className="text-sm text-foreground-muted">
            {gt`Enable Bot on a connected environment in Bot settings.`}
          </Text>
        </View>
      ) : (
        props.visibleTargets.map((target, index) => {
          const canManage = props.inbox.permissionsFor(target.environmentId).canManageSupervision;
          const envOptimistic = optimisticSettings[target.environmentId];
          const globalSupervision =
            envOptimistic?.botGlobalSupervision ?? target.settings.botGlobalSupervision;
          const autoRemediate = envOptimistic?.botAutoRemediate ?? target.settings.botAutoRemediate;
          const targetBotName = localizedBotName(target.settings.botName, m);
          return (
            <View
              key={target.environmentId}
              className={cn(index > 0 && "border-t border-border-subtle pt-4")}
            >
              <View className="pb-2">
                <Text
                  data-privacy="project"
                  className="text-xs font-t3-semibold text-foreground-muted"
                  numberOfLines={1}
                >
                  {props.showEnvironmentMeta ? `${target.label} · ${targetBotName}` : targetBotName}
                </Text>
              </View>

              <View className="flex-row items-center justify-between gap-3 border-b border-border-subtle py-3">
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text className="text-sm font-t3-medium text-foreground">
                    {gt`Supervise all active threads`}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {gt`Watch active threads automatically unless paused.`}
                  </Text>
                </View>
                <ThemedSwitch
                  accessibilityLabel={
                    props.showEnvironmentMeta
                      ? gt`${{ machine: target.label }}: Supervise all active threads`
                      : gt`Supervise all active threads`
                  }
                  value={globalSupervision}
                  disabled={!canManage || toggleBusyKey !== null}
                  onValueChange={(value) =>
                    void handleToggleSetting(target, "botGlobalSupervision", value)
                  }
                />
              </View>

              <View className="flex-row items-center justify-between gap-3 border-b border-border-subtle py-3">
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text className="text-sm font-t3-medium text-foreground">
                    {gt`Auto-fix issues before reporting`}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {gt`Wake coding threads to fix failing checks or review feedback.`}
                  </Text>
                </View>
                <ThemedSwitch
                  accessibilityLabel={
                    props.showEnvironmentMeta
                      ? gt`${{ machine: target.label }}: Auto-fix issues before reporting`
                      : gt`Auto-fix issues before reporting`
                  }
                  value={autoRemediate}
                  disabled={!canManage || toggleBusyKey !== null}
                  onValueChange={(value) =>
                    void handleToggleSetting(target, "botAutoRemediate", value)
                  }
                />
              </View>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Watchdog`}
                disabled={props.onOpenSupervision === undefined}
                onPress={() => props.onOpenSupervision?.(target.environmentId, targetBotName)}
                className="min-h-11 flex-row items-center justify-between gap-3 border-b border-border-subtle py-3 active:opacity-70"
              >
                <Text className="text-sm font-t3-medium text-foreground">{gt`Watchdog`}</Text>
                <View className="flex-row items-center gap-1.5">
                  <Text className="text-xs text-foreground-muted">
                    {target.settings.botWatchdogSemanticInspection
                      ? gt`Semantic check on`
                      : gt`Basic check`}
                  </Text>
                  {props.onOpenSupervision !== undefined ? (
                    <SymbolView
                      name="chevron.right"
                      size={12}
                      tintColorClassName="accent-foreground-muted"
                      type="monochrome"
                    />
                  ) : null}
                </View>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`WeChat`}
                disabled={props.onOpenWechat === undefined}
                onPress={() => props.onOpenWechat?.(target.environmentId)}
                className="min-h-11 flex-row items-center justify-between gap-3 border-b border-border-subtle py-3 active:opacity-70"
              >
                <Text className="text-sm font-t3-medium text-foreground">{gt`WeChat`}</Text>
                <View className="flex-row items-center gap-1.5">
                  <View
                    className={cn(
                      "size-1.5 rounded-full",
                      target.settings.botWechatEnabled
                        ? "bg-adaptive-emerald-600-400"
                        : "bg-foreground-muted/35",
                    )}
                  />
                  <Text className="text-xs text-foreground-muted">
                    {target.settings.botWechatEnabled
                      ? gt({ context: "wechat integration status enabled" })`Enabled`
                      : gt({ context: "wechat integration status disabled" })`Off`}
                  </Text>
                  {props.onOpenWechat !== undefined ? (
                    <SymbolView
                      name="chevron.right"
                      size={12}
                      tintColorClassName="accent-foreground-muted"
                      type="monochrome"
                    />
                  ) : null}
                </View>
              </Pressable>

              <View className="flex-row flex-wrap items-center gap-2 pt-3">
                <Button
                  label={gt`Memory & instructions`}
                  size="inline"
                  tone="secondary"
                  onPress={() => props.onOpenMemory(target.environmentId)}
                />
                <Button
                  label={gt`Bot settings`}
                  size="inline"
                  tone="text"
                  onPress={() => props.onOpenSettings(target.environmentId)}
                />
              </View>
            </View>
          );
        })
      )}
    </View>
  );
}

export interface BotQuickHandoffBarProps {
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
  const [handoffDraft, setHandoffDraft] = useState("");
  const [handoffImages, setHandoffImages] = useState<ReadonlyArray<DraftComposerImageAttachment>>(
    [],
  );
  const [pickingImages, setPickingImages] = useState(false);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const mountedRef = useRef(true);
  const unsentImagesRef = useRef<ReadonlyArray<DraftComposerImageAttachment>>([]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- deletes staged local image files if unmounted without handing off
  useEffect(() => {
    mountedRef.current = true;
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
    const draftKey = scopedThreadKey({ environmentId: targetEnvId, threadId: botThreadId });
    if (trimmed !== "") {
      const existing = getComposerDraftSnapshot(draftKey).text;
      appendComposerDraftText(draftKey, existing.trim() === "" ? trimmed : `\n\n${trimmed}`);
    }
    if (stagedImages.length > 0) {
      const rejected = appendComposerDraftAttachments(draftKey, stagedImages);
      if (rejected > 0) {
        Dialog.alert(
          gt`Too many attachments`,
          gt`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
        );
      }
    }
    unsentImagesRef.current = [];
    setHandoffImages([]);
    setHandoffDraft("");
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
            onChangeText={setHandoffDraft}
            editable={!handoffBusy}
            multiline
            scrollEnabled
            textAlignVertical="center"
            placeholder={gt`Hand off a task or attach an image to ${{ name: localizedBotName(dispatchTarget.settings.botName, m) }}…`}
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
