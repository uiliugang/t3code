import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { cn } from "../lib/cn";
import { useGlobalEnvironmentFilter } from "../state/global-environment-filter";
import { threadListEnvironmentsAtom } from "../state/presentation";
import { appReturningAtom } from "../state/threads";
import { useWorkspaceState } from "../state/workspace";
import {
  environmentTone,
  homeListFilterEnvironments,
  type HomeListFilterMenuEnvironment,
} from "../features/home/home-list-filter-menu";
import { SymbolView } from "./ui/AppSymbol";
import { AppText as Text } from "./ui/AppText";
import { Sheet } from "./ui/Sheet";
import { SheetScrollView } from "./ui/SheetScrollView";

function environmentSubtitle(
  environment: HomeListFilterMenuEnvironment,
  tone: ReturnType<typeof environmentTone>,
  gt: ReturnType<typeof useGT>,
) {
  switch (tone) {
    case "online":
      return environment.displayUrl ?? gt`Connected`;
    case "quiet":
      return environment.displayUrl;
    case "pending":
      if (environment.awaitingApproval) return gt`Waiting for approval`;
      if (environment.waitingForBridgeHost !== undefined) {
        return gt`Waiting for ${{ host: environment.waitingForBridgeHost }} to connect.`;
      }
      return environment.connectionState === "connecting" ? gt`Connecting…` : gt`Reconnecting…`;
    case "offline":
      return environment.displayUrl
        ? gt`Offline · ${{ url: environment.displayUrl }}`
        : gt`Offline`;
  }
}

function sortEnvironmentsOfflineLast(environments: ReadonlyArray<HomeListFilterMenuEnvironment>) {
  return [...environments].sort(
    (a, b) =>
      Number(environmentTone(a, false) === "offline") -
      Number(environmentTone(b, false) === "offline"),
  );
}

function connectionCounts(
  environments: ReadonlyArray<HomeListFilterMenuEnvironment>,
  appReturning: boolean,
) {
  const counts = { online: 0, pending: 0, quiet: 0, offline: 0 };
  for (const environment of environments) counts[environmentTone(environment, appReturning)]++;
  const tone =
    counts.offline === environments.length
      ? "bg-danger-foreground"
      : counts.pending > 0 || counts.offline > 0
        ? "bg-warning-foreground"
        : counts.quiet > 0
          ? null
          : "bg-adaptive-emerald-600-400";
  return { ...counts, tone };
}

export interface GlobalEnvironmentPickerSheetProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onManageEnvironments?: () => void;
}

export function GlobalEnvironmentPickerSheet({
  open,
  onClose,
  onManageEnvironments,
}: GlobalEnvironmentPickerSheetProps) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const appReturning = useAtomValue(appReturningAtom);
  const { environments: workspaceEnvironments } = useWorkspaceState();
  const machines = useAtomValue(
    threadListEnvironmentsAtom,
    (state) => state.machineByEnvironmentId,
  );
  const rawEnvironments = homeListFilterEnvironments(workspaceEnvironments, machines);
  const environments = sortEnvironmentsOfflineLast(rawEnvironments);
  const knownIds = environments.map((env) => env.environmentId);
  const filter = useGlobalEnvironmentFilter(knownIds);

  if (!open) return null;

  const totalCount = environments.length;
  const counts = connectionCounts(environments, appReturning);
  const selectedCount = filter.visibleEnvironmentIds.length;
  const allSelected = selectedCount === totalCount;
  return (
    <Sheet open={open} title={gt`Environments`} halfHeight onClose={onClose}>
      <SheetScrollView
        contentContainerClassName="gap-2 px-4 pt-2"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 16 }}
      >
        <View className="flex-row items-center justify-between px-2 py-1">
          <Text className="text-xs font-t3-medium text-foreground-muted">
            {gt`Applies across threads, Bot, board, PRs, skills, and usage`}
          </Text>
          {totalCount > 0 && counts.quiet === 0 ? (
            <View className="flex-row items-center gap-1.5">
              <View className={cn("size-2 rounded-full", counts.tone)} />
              <Text className="text-xs font-t3-medium text-foreground-muted tabular-nums">
                {gt`${{ online: counts.online }}/${{ total: totalCount }} online`}
              </Text>
            </View>
          ) : null}
        </View>

        <Pressable
          accessibilityRole="checkbox"
          accessibilityLabel={gt`All environments`}
          accessibilityState={{ checked: allSelected ? true : selectedCount > 0 ? "mixed" : false }}
          onPress={() => {
            if (allSelected) {
              filter.setExcludedEnvironmentIds(new Set(knownIds));
            } else {
              filter.clearEnvironmentFilter();
            }
          }}
          className={cn(
            "min-h-12 flex-row items-center justify-between rounded-xl px-3 py-2.5",
            allSelected ? "bg-subtle" : "active:bg-subtle/70",
          )}
        >
          <View className="flex-row items-center gap-3">
            <View
              className={cn(
                "size-5 items-center justify-center rounded-md border",
                allSelected
                  ? "border-foreground bg-foreground"
                  : selectedCount > 0
                    ? "border-foreground bg-foreground/20"
                    : "border-input-border bg-transparent",
              )}
            >
              {allSelected ? (
                <SymbolView
                  name="checkmark"
                  size={12}
                  tintColorClassName="accent-screen"
                  type="monochrome"
                />
              ) : selectedCount > 0 ? (
                <SymbolView
                  name="minus"
                  size={12}
                  tintColorClassName="accent-foreground"
                  type="monochrome"
                />
              ) : null}
            </View>
            <Text className="text-sm font-t3-medium text-foreground">{gt`All environments`}</Text>
          </View>
          <Text className="text-xs text-foreground-muted tabular-nums">{totalCount}</Text>
        </Pressable>

        <View className="gap-1">
          {environments.map((environment) => {
            const tone = environmentTone(environment, appReturning);
            const showsOffline = tone === "offline";
            const subtitle = environmentSubtitle(environment, tone, gt);
            const checked = !filter.excludedEnvironmentIds.has(environment.environmentId);
            const isOnlySelected = checked && selectedCount === 1;
            const canSolo = totalCount > 1 && !isOnlySelected;

            return (
              <View
                key={environment.environmentId}
                className={cn(
                  "min-h-13 flex-row items-center gap-2 rounded-xl px-3 py-2",
                  checked ? "bg-subtle/65" : "",
                )}
              >
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityLabel={environment.label}
                  accessibilityState={{ checked }}
                  onPress={() => filter.toggleEnvironmentId(environment.environmentId)}
                  className="min-w-0 flex-1 flex-row items-center gap-3 py-0.5 active:opacity-75"
                >
                  <View
                    className={cn(
                      "size-5 items-center justify-center rounded-md border",
                      checked
                        ? "border-foreground bg-foreground"
                        : "border-input-border bg-transparent",
                    )}
                  >
                    {checked ? (
                      <SymbolView
                        name="checkmark"
                        size={12}
                        tintColorClassName="accent-screen"
                        type="monochrome"
                      />
                    ) : null}
                  </View>
                  <SymbolView
                    name={environment.icon ?? "server.rack"}
                    size={16}
                    tintColorClassName={
                      showsOffline ? "accent-foreground-muted" : "accent-foreground"
                    }
                    type="monochrome"
                  />
                  <View className="min-w-0 flex-1">
                    <Text
                      numberOfLines={1}
                      className={cn(
                        "text-sm font-t3-medium",
                        showsOffline ? "text-foreground-muted" : "text-foreground",
                      )}
                    >
                      {environment.label}
                    </Text>
                    {subtitle ? (
                      <Text
                        numberOfLines={1}
                        className={cn(
                          "text-xs",
                          showsOffline
                            ? "text-danger-foreground"
                            : tone === "pending"
                              ? "text-warning-foreground"
                              : "text-foreground-muted",
                        )}
                      >
                        {subtitle}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>

                <View className="flex-row items-center gap-2">
                  {canSolo ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Only ${{ environment: environment.label }}`}
                      onPress={() => {
                        filter.soloEnvironmentId(environment.environmentId);
                        onClose();
                      }}
                      className="rounded-lg border border-border px-2.5 py-1 active:bg-subtle"
                    >
                      <Text className="text-xs font-t3-medium text-foreground-muted">
                        {gt`Only`}
                      </Text>
                    </Pressable>
                  ) : null}
                  {tone !== "quiet" ? (
                    <View
                      className={cn(
                        "size-2 rounded-full",
                        showsOffline
                          ? "bg-danger-foreground"
                          : tone === "pending"
                            ? "bg-warning-foreground"
                            : "bg-adaptive-emerald-600-400",
                      )}
                    />
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>

        {onManageEnvironments ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Manage environments`}
            onPress={() => {
              onClose();
              onManageEnvironments();
            }}
            className="mt-2 min-h-11 flex-row items-center justify-center gap-2 rounded-xl border border-border px-4 py-2.5 active:bg-subtle"
          >
            <SymbolView
              name="desktopcomputer"
              size={15}
              tintColorClassName="accent-foreground"
              type="monochrome"
            />
            <Text className="text-sm font-t3-medium text-foreground">
              {gt`Manage environments`}
            </Text>
          </Pressable>
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}

/**
 * Compact header trigger for the global environment filter. Auto-hides when only one environment
 * exists and no stale filter is active (matching desktop `SidebarEnvironmentRailSwitcher`), unless
 * `alwaysShow` is set.
 */
export function GlobalEnvironmentPill(props: {
  readonly onManageEnvironments?: () => void;
  readonly alwaysShow?: boolean;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const appReturning = useAtomValue(appReturningAtom);
  const { environments: workspaceEnvironments } = useWorkspaceState();
  const machines = useAtomValue(
    threadListEnvironmentsAtom,
    (state) => state.machineByEnvironmentId,
  );
  const rawEnvironments = homeListFilterEnvironments(workspaceEnvironments, machines);
  const environments = sortEnvironmentsOfflineLast(rawEnvironments);
  const knownIds: ReadonlyArray<EnvironmentId> = environments.map((env) => env.environmentId);
  const filter = useGlobalEnvironmentFilter(knownIds);

  if (environments.length === 0) return null;
  if (!props.alwaysShow && environments.length <= 1 && !filter.isFiltered) return null;

  const selected = environments.filter(
    (env) => !filter.excludedEnvironmentIds.has(env.environmentId),
  );
  const statusTone = connectionCounts(selected, appReturning).tone;

  const label = !filter.isFiltered
    ? environments.length === 1
      ? environments[0]!.label
      : gt`All environments`
    : selected.length === 0
      ? gt`No environments`
      : selected.length === 1
        ? selected[0]!.label
        : gt`${plural(
            { count: selected.length },
            {
              other: part`${{ count: selected.length }} environments`,
            },
          )}`;

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Filter environments: ${{ environments: label }}`}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(true)}
        className="min-h-[44px] min-w-[44px] max-w-full shrink justify-center active:opacity-75 android:min-h-[48px] android:min-w-[48px]"
      >
        <View
          className={cn(
            "min-w-0 max-w-full shrink flex-row items-center gap-1.5 rounded-lg border px-2.5",
            props.compact ? "h-8" : "h-9",
            filter.isFiltered ? "border-input-border bg-subtle" : "border-border bg-screen",
          )}
        >
          {statusTone ? <View className={cn("size-2 shrink-0 rounded-full", statusTone)} /> : null}
          <Text
            numberOfLines={1}
            className="min-w-0 max-w-36 shrink text-xs font-t3-semibold text-foreground"
          >
            {label}
          </Text>
          <View className="shrink-0">
            <SymbolView
              name="chevron.down"
              size={11}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
          </View>
        </View>
      </Pressable>
      <GlobalEnvironmentPickerSheet
        open={open}
        onClose={() => setOpen(false)}
        onManageEnvironments={props.onManageEnvironments}
      />
    </>
  );
}
