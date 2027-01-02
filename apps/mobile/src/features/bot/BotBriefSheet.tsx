import { botQuickInvokeDraftKey } from "@t3tools/client-runtime/bot-quick-invoke-drafts";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { cn } from "../../lib/cn";
import { useActiveBotTargets, useAllConnectedBotOverviews } from "../../state/bot";
import { migrateBotQuickInvokeDraft } from "../../state/botQuickInvokeDrafts";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import {
  filterVisibleEnvironments,
  useGlobalEnvironmentFilter,
} from "../../state/global-environment-filter";
import { BotBriefContent, BotQuickHandoffBar } from "./BotBriefShared";
import { buildMobileBriefActiveThreads, type ActiveBotTarget } from "./bot.logic";
import { useMobileMultiEnvBotInboxActions } from "./useMobileMultiEnvBotInboxActions";

export interface BotBriefSheetProps {
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly currentThreadId?: ThreadId | null | undefined;
  readonly onClose: () => void;
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
  readonly onOpenSupervision?:
    | ((environmentId: EnvironmentId, botName: string) => void)
    | undefined;
  readonly onSelectEnvironment?: ((environmentId: EnvironmentId) => void) | undefined;
}

/**
 * Unified multi-machine Daily Brief bottom sheet over Bot: surfaces cross-machine pending calls,
 * key updates, active supervised threads, and a quick cross-machine handoff bar.
 */
export function BotBriefSheet(props: BotBriefSheetProps) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const barOverlap = useBarOverlap();

  const allTargets = useActiveBotTargets();
  const globalFilter = useGlobalEnvironmentFilter(allTargets.map((target) => target.environmentId));
  const globallyVisibleTargets = filterVisibleEnvironments(
    allTargets,
    globalFilter.excludedEnvironmentIds,
  );
  const targets = globallyVisibleTargets.length > 0 ? globallyVisibleTargets : allTargets;
  const effectiveExcludedIds =
    globallyVisibleTargets.length > 0
      ? globalFilter.excludedEnvironmentIds
      : new Set<EnvironmentId>();
  const overviewsByEnv = useAllConnectedBotOverviews();
  const threadShells = useQuietThreadShells();
  const projects = useProjects();

  const [filterEnvironmentId, setFilterEnvironmentId] = useState<EnvironmentId | null>(null);
  const [handoffEnvironmentId, setHandoffEnvironmentId] = useState<EnvironmentId | null>(
    props.activeEnvironmentId,
  );
  const currentThreadId = props.currentThreadId ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- migrates any env-scoped draft once ensureBot resolves the Bot thread id, whether while open or after reopen
  useEffect(() => {
    if (props.activeEnvironmentId === null || currentThreadId === null) return;
    migrateBotQuickInvokeDraft(
      botQuickInvokeDraftKey({ environmentId: props.activeEnvironmentId }),
      botQuickInvokeDraftKey({
        environmentId: props.activeEnvironmentId,
        threadId: currentThreadId,
      }),
    );
  }, [props.activeEnvironmentId, currentThreadId]);

  const isMultiMachine = targets.length >= 2;
  const validFilterEnvId =
    isMultiMachine &&
    filterEnvironmentId !== null &&
    targets.some((target) => target.environmentId === filterEnvironmentId)
      ? filterEnvironmentId
      : null;
  const showAllMachines = isMultiMachine && validFilterEnvId === null;
  const filteredTargets =
    validFilterEnvId === null
      ? targets
      : targets.filter((target) => target.environmentId === validFilterEnvId);

  const dispatchTarget: ActiveBotTarget | null =
    (validFilterEnvId !== null
      ? targets.find((target) => target.environmentId === validFilterEnvId)
      : handoffEnvironmentId !== null
        ? targets.find((target) => target.environmentId === handoffEnvironmentId)
        : undefined) ??
    (props.activeEnvironmentId !== null
      ? targets.find((target) => target.environmentId === props.activeEnvironmentId)
      : undefined) ??
    targets[0] ??
    null;

  const openThreadAndClose = (threadId: ThreadId, environmentId?: EnvironmentId) => {
    const resolvedEnv = environmentId ?? dispatchTarget?.environmentId ?? props.activeEnvironmentId;
    props.onClose();
    if (resolvedEnv !== null) {
      props.onOpenThread(threadId, resolvedEnv);
    }
  };

  const inbox = useMobileMultiEnvBotInboxActions({
    filterEnvironmentId: validFilterEnvId,
    onOpenThread: openThreadAndClose,
    onDismissSurface: props.onClose,
    currentThreadId: props.currentThreadId ?? null,
    currentEnvironmentId: props.activeEnvironmentId,
  });

  const visibleNeedsYou = filterVisibleEnvironments(inbox.needsYou, effectiveExcludedIds);
  const visibleSettledReceipts = filterVisibleEnvironments(
    inbox.settledReceipts,
    effectiveExcludedIds,
  );
  const visibleUpdates = filterVisibleEnvironments(inbox.updates, effectiveExcludedIds);
  const totalVisiblePendingCount = targets.reduce(
    (sum, target) =>
      sum + (inbox.aggregation.byEnvironment.get(target.environmentId)?.pendingCount ?? 0),
    0,
  );

  const activeThreads = buildMobileBriefActiveThreads({
    targets: filteredTargets,
    overviewsByEnv,
    threads: threadShells,
    projects,
  });

  return (
    <Sheet title={gt`Daily Brief`} onClose={props.onClose} expanded>
      <KeyboardAvoidingView automaticOffset behavior="padding" style={{ flex: 1 }}>
        {isMultiMachine ? (
          <View
            className="border-b border-border-subtle px-5 pb-2.5"
            style={{ paddingTop: barOverlap + 12 }}
          >
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              accessibilityLabel={gt`Filter by machine`}
              className="shrink-0 grow-0"
              contentContainerClassName="flex-row items-center gap-1.5"
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`All machines`}
                accessibilityState={{ selected: validFilterEnvId === null }}
                onPress={() => setFilterEnvironmentId(null)}
                className={cn(
                  "min-h-8 flex-row items-center gap-1.5 rounded-md border px-2.5 py-1",
                  validFilterEnvId === null
                    ? "border-foreground bg-foreground"
                    : "border-border bg-subtle active:bg-card",
                )}
              >
                <Text
                  className={cn(
                    "text-xs font-t3-medium",
                    validFilterEnvId === null ? "text-screen" : "text-foreground-muted",
                  )}
                >
                  {gt`All machines`}
                </Text>
                {totalVisiblePendingCount > 0 ? (
                  <Text
                    className={cn(
                      "rounded-full px-1.5 py-0.5 text-2xs font-t3-semibold tabular-nums",
                      validFilterEnvId === null
                        ? "bg-screen/20 text-screen"
                        : "bg-warning/20 text-warning-foreground",
                    )}
                  >
                    {totalVisiblePendingCount}
                  </Text>
                ) : null}
              </Pressable>
              {targets.map((target) => {
                const selected = validFilterEnvId === target.environmentId;
                const summary = inbox.aggregation.byEnvironment.get(target.environmentId);
                const pendingCount = summary?.pendingCount ?? 0;
                const hasDanger = summary?.hasDanger === true;
                return (
                  <Pressable
                    key={target.environmentId}
                    accessibilityRole="button"
                    accessibilityLabel={
                      pendingCount > 0
                        ? gt`${{ label: target.label }}, ${{ count: pendingCount }} pending`
                        : target.label
                    }
                    accessibilityState={{ selected }}
                    onPress={() => {
                      setFilterEnvironmentId(target.environmentId);
                      setHandoffEnvironmentId(target.environmentId);
                    }}
                    className={cn(
                      "min-h-8 flex-row items-center gap-1.5 rounded-md border px-2.5 py-1",
                      selected
                        ? "border-foreground bg-foreground"
                        : "border-border bg-subtle active:bg-card",
                    )}
                  >
                    <EnvironmentMachineSymbol
                      kind={target.machineKind ?? "server"}
                      size={12}
                      tintColorClassName={selected ? "text-screen" : "text-foreground-muted"}
                    />
                    <Text
                      data-privacy="project"
                      className={cn(
                        "max-w-32 text-xs font-t3-medium",
                        selected ? "text-screen" : "text-foreground-muted",
                      )}
                      numberOfLines={1}
                    >
                      {target.label}
                    </Text>
                    {hasDanger ? (
                      <View className="size-1.5 shrink-0 rounded-full bg-danger-foreground" />
                    ) : pendingCount > 0 ? (
                      <View className="size-1.5 shrink-0 rounded-full bg-warning-foreground" />
                    ) : null}
                    {pendingCount > 0 ? (
                      <Text
                        className={cn(
                          "rounded-full px-1.5 py-0.5 text-2xs font-t3-semibold tabular-nums",
                          selected
                            ? "bg-screen/20 text-screen"
                            : hasDanger
                              ? "bg-danger/20 text-danger-foreground"
                              : "bg-warning/20 text-warning-foreground",
                        )}
                      >
                        {pendingCount}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        ) : null}

        <SheetScrollView
          className="flex-1"
          nestedScrollEnabled
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            paddingHorizontal: 20,
            paddingTop: isMultiMachine ? 12 : barOverlap + 12,
            paddingBottom: 16,
          }}
        >
          <BotBriefContent
            visibleTargets={filteredTargets}
            showEnvironmentMeta={showAllMachines}
            needsYou={visibleNeedsYou}
            settledReceipts={visibleSettledReceipts}
            updates={visibleUpdates}
            inbox={inbox}
            activeThreads={activeThreads}
            dispatchTarget={dispatchTarget}
            overviewsByEnv={overviewsByEnv}
            onOpenThread={openThreadAndClose}
            onSelectFilterEnvironment={
              isMultiMachine
                ? (environmentId) => {
                    setFilterEnvironmentId(environmentId);
                    setHandoffEnvironmentId(environmentId);
                  }
                : undefined
            }
            onOpenChat={
              props.onSelectEnvironment
                ? (environmentId) => {
                    props.onSelectEnvironment?.(environmentId);
                    props.onClose();
                  }
                : undefined
            }
            onOpenSupervision={
              props.onOpenSupervision
                ? (environmentId, targetBotName) => {
                    props.onClose();
                    props.onOpenSupervision?.(environmentId, targetBotName);
                  }
                : undefined
            }
          />
        </SheetScrollView>

        <BotQuickHandoffBar
          draftKey={botQuickInvokeDraftKey({
            environmentId: props.activeEnvironmentId,
            threadId: props.currentThreadId,
          })}
          targets={targets}
          dispatchTarget={dispatchTarget}
          onSelectTargetEnvironment={(environmentId) => setHandoffEnvironmentId(environmentId)}
          overviewsByEnv={overviewsByEnv}
          onDispatched={(targetEnvId) => {
            props.onSelectEnvironment?.(targetEnvId);
            props.onClose();
          }}
          bottomPadding={Math.max(insets.bottom, 12)}
          surface="sheet"
          showTargetPicker={showAllMachines}
        />
      </KeyboardAvoidingView>
    </Sheet>
  );
}
