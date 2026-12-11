import {
  BOT_ROUTER_INBOX_KIND_LABELS,
  hasQueueDockContent,
} from "@t3tools/client-runtime/bot-inbox";
import type { ThreadId } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { BotSettledReceiptRow } from "./BotInboxCard";
import type { MobileBotInboxActions } from "./useMobileBotInboxActions";

/**
 * Manus-style one-line queue directly above the composer on the Bot tab. Collapsed by default;
 * expands into the pending decisions, settled receipts, and running lanes.
 */
export function BotQueueDock({
  inbox,
  onOpenThread,
  onOpenSupervision,
}: {
  readonly inbox: MobileBotInboxActions;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onOpenSupervision: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const items = inbox.items;
  const lanes = inbox.lanes;
  const settledReceipts = inbox.settledReceipts;
  // Settled receipts already render in place in the feed, so the dock only exists for pending
  // decisions or running lanes; otherwise it would leave an idle row above the composer.
  if (!hasQueueDockContent({ items: items.length, lanes: lanes.length })) return null;

  const hasCircuit = items.some((item) => item.kind === "watchdog_circuit_open");
  const dotClass =
    items.length > 0
      ? hasCircuit
        ? "bg-danger-foreground"
        : "bg-warning-foreground"
      : "bg-adaptive-emerald-600-400";
  const parts = [
    items.length > 0
      ? gt`${plural(
          { count: items.length },
          {
            one: part`${{ count: items.length }} needing a decision`,
            other: part`${{ count: items.length }} needing a decision`,
          },
        )}`
      : null,
    lanes.length > 0
      ? gt`${plural(
          { count: lanes.length },
          {
            one: part`${{ count: lanes.length }} lane running`,
            other: part`${{ count: lanes.length }} lanes running`,
          },
        )}`
      : null,
  ].filter((value): value is string => value !== null);
  const summary = items[0]?.targetTitle ?? lanes[0]?.targetTitle ?? "";

  return (
    <View className="overflow-hidden rounded-2xl border border-input-border bg-card">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        className="min-h-10 flex-row items-center justify-between gap-3 px-3 py-2"
      >
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          <View className={cn("size-2 shrink-0 rounded-full", dotClass)} />
          <Text className="shrink-0 text-xs font-t3-semibold text-foreground tabular-nums">
            {parts.length > 0 ? parts.join(" · ") : (settledReceipts[0]?.actionLabel ?? "")}
          </Text>
          <Text
            data-privacy="title"
            className="min-w-0 flex-1 text-xs text-foreground-muted"
            numberOfLines={1}
          >
            {summary}
          </Text>
        </View>
        <Text className="text-xs text-foreground-muted">{expanded ? "▾" : "▴"}</Text>
      </Pressable>
      {expanded ? (
        <ScrollView
          className="max-h-72 border-t border-border/60"
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ padding: 6 }}
        >
          {items.map((item) => {
            const primary = inbox.resolvePrimaryAction(item);
            const laneExists =
              item.laneThreadId !== null && inbox.existingLaneIds.has(String(item.laneThreadId));
            // The prompt lives on the target thread for approvals and questions; only fall back to
            // an existing lane when there is no target. Never push a lane the server never created.
            const openId = item.targetThreadId ?? (laneExists ? item.laneThreadId : null);
            return (
              <View key={item.id} className="flex-row items-center gap-2 px-1.5 py-1.5">
                <Text className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-2xs font-t3-medium text-foreground-muted">
                  {m(BOT_ROUTER_INBOX_KIND_LABELS[item.kind])}
                </Text>
                <Pressable
                  className="min-w-0 flex-1"
                  disabled={openId === null}
                  onPress={() => {
                    if (openId === null) return;
                    setExpanded(false);
                    onOpenThread(openId);
                  }}
                >
                  <Text data-privacy="title" className="text-xs text-foreground" numberOfLines={1}>
                    {item.targetTitle}
                  </Text>
                </Pressable>
                {primary !== null ? (
                  <Button
                    label={primary.label}
                    size="compact"
                    tone="secondary"
                    loading={primary.busy}
                    disabled={primary.disabled}
                    onPress={primary.run}
                  />
                ) : null}
              </View>
            );
          })}
          {settledReceipts.map((receipt) => (
            <BotSettledReceiptRow key={receipt.id} receipt={receipt} />
          ))}
          {lanes.map((lane) => (
            <View
              key={String(lane.targetThreadId)}
              className="flex-row items-center gap-2 px-1.5 py-1.5"
            >
              <View
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  lane.laneStatus === "failed"
                    ? "bg-danger-foreground"
                    : "bg-adaptive-emerald-600-400",
                )}
              />
              <Text
                className="min-w-0 flex-1 text-xs text-foreground"
                data-privacy="title"
                numberOfLines={1}
              >
                {lane.targetTitle}
              </Text>
              <Button
                label={gt({ context: "verb, open a supervision lane" })`View`}
                size="compact"
                tone="text"
                onPress={() => {
                  setExpanded(false);
                  onOpenThread(lane.laneExists ? lane.laneThreadId : lane.targetThreadId);
                }}
              />
            </View>
          ))}
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              setExpanded(false);
              onOpenSupervision();
            }}
            className="min-h-10 justify-center px-1.5"
          >
            <Text className="text-xs font-t3-medium text-primary-text">{gt`Open supervision`}</Text>
          </Pressable>
        </ScrollView>
      ) : null}
    </View>
  );
}
