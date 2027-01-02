import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { msg, part, plural, useMessages } from "gt-react";

import { useUiTranslation } from "../../hooks/useUiTranslation";
import { useEnvironmentQuery } from "../../state/query";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useServerConfigs } from "../../state/entities";
import { shouldShowInstanceBadge } from "../../providerInstances";
import { cn } from "~/lib/utils";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import type { SidebarProviderEntry } from "./SidebarThreadRow";
import {
  buildLatestTimelineRunFromShell,
  computeTimelineRunDurationMs,
  computeTimelineTotalDurationMs,
  formatTimelineDuration,
  formatTimelineTimeRange,
  formatTimelineTimestamp,
  mergeTimelineRuns,
  resolveTimelineFooterModel,
  resolveTimelineModelLabel,
  resolveTimelineSettledAt,
  TIMELINE_DEFAULT_VISIBLE_RUNS,
  TIMELINE_FETCH_DWELL_MS,
  TIMELINE_HISTORY_LIMIT,
  timelineRunFromEntry,
  type TimelineRunCategory,
} from "./threadRunTimeline";

function categoryDotClassName(category: TimelineRunCategory): string {
  switch (category) {
    case "running":
      return "bg-info";
    case "waiting":
      return "bg-muted-foreground/70";
    case "queued":
      return "border border-muted-foreground/60 bg-background";
    case "completed":
      return "bg-success";
    case "stopped":
      return "bg-warning";
    case "interrupted":
      return "bg-muted-foreground";
    case "failed":
      return "bg-error";
    case "rolled_back":
      return "bg-muted-foreground/50";
  }
}

function categoryTextClassName(category: TimelineRunCategory): string {
  switch (category) {
    case "failed":
      return "text-error";
    case "stopped":
      return "text-warning";
    case "running":
      return "text-info-foreground";
    default:
      return "text-foreground/75";
  }
}

export function SidebarThreadTimeline(props: {
  thread: EnvironmentThreadShell;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  /** When true, delays history fetch until dwell completes and never triggers on quick sweep. */
  dwellFetch?: boolean;
}) {
  const { thread, providerEntryByInstanceId } = props;
  const t = useUiTranslation();
  const messages = useMessages();
  const configs = useServerConfigs();
  const supportsRunTimeline =
    configs.get(thread.environmentId)?.environment?.capabilities?.threadRunTimeline === true;

  const [historyEnabled, setHistoryEnabled] = useState(false);
  const [expanded, setExpanded] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for a brief hover dwell before issuing the metadata-only history RPC so quick pointer sweeps never fetch
  useEffect(() => {
    if (!supportsRunTimeline || props.dwellFetch === false) return;
    const timer = window.setTimeout(() => {
      setHistoryEnabled(true);
    }, TIMELINE_FETCH_DWELL_MS);
    return () => window.clearTimeout(timer);
  }, [supportsRunTimeline, props.dwellFetch]);

  const queryEnabled = supportsRunTimeline && (historyEnabled || props.dwellFetch === false);
  const timelineQuery = useEnvironmentQuery(
    queryEnabled
      ? orchestrationEnvironment.threadRunTimeline({
          environmentId: thread.environmentId,
          input: {
            threadId: thread.id,
            limit: TIMELINE_HISTORY_LIMIT,
          },
        })
      : null,
  );
  const { refresh: refreshTimeline } = timelineQuery;
  const fetchedRuns = timelineQuery.data ? timelineQuery.data.runs.map(timelineRunFromEntry) : [];
  const shellLatest = buildLatestTimelineRunFromShell(thread);
  const cachedLatestMismatch = (() => {
    if (!shellLatest || timelineQuery.data === null) return false;
    if (fetchedRuns[0]?.id !== shellLatest.id) return true;
    const match = fetchedRuns.find((run) => run.id === shellLatest.id);
    if (!match) return true;
    return (
      match.status !== shellLatest.status ||
      (shellLatest.completedAt !== null && match.completedAt !== shellLatest.completedAt) ||
      (shellLatest.stopRequested && !match.stopRequested)
    );
  })();
  const runSignature = `${thread.source.latestRunId ?? ""}:${shellLatest?.status ?? ""}:${shellLatest?.completedAt ?? ""}:${shellLatest?.stopRequested ? "1" : "0"}`;
  const refreshedSignatureRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes the cached timeline once per run signature when live shell state diverges from the 30s cached response
  useEffect(() => {
    if (!queryEnabled || timelineQuery.data === null || timelineQuery.isPending) return;
    if (!cachedLatestMismatch) {
      refreshedSignatureRef.current = runSignature;
      return;
    }
    if (refreshedSignatureRef.current === runSignature) return;
    refreshedSignatureRef.current = runSignature;
    refreshTimeline();
  }, [
    queryEnabled,
    timelineQuery.data,
    timelineQuery.isPending,
    cachedLatestMismatch,
    runSignature,
    refreshTimeline,
  ]);

  const runs = mergeTimelineRuns(fetchedRuns, shellLatest);
  const hasActiveRun = runs.some((run) => run.category === "running" || run.category === "waiting");

  const readNowMs = () => toServerClock(thread.environmentId, secondTick.getSnapshot());
  const nowMs = useSyncExternalStore(
    hasActiveRun ? secondTick.subscribe : noopSubscribe,
    readNowMs,
    readNowMs,
  );

  const settledAt = resolveTimelineSettledAt(thread);
  const totalCount = Math.max(runs.length, timelineQuery.data?.totalCount ?? 0);
  const visibleRuns = expanded ? runs : runs.slice(0, TIMELINE_DEFAULT_VISIBLE_RUNS);
  const hiddenCount = Math.max(0, runs.length - visibleRuns.length);

  const totalDurationReady =
    !supportsRunTimeline || timelineQuery.data !== null || timelineQuery.error !== null;
  const totalDurationMs = totalDurationReady
    ? computeTimelineTotalDurationMs(runs, nowMs, timelineQuery.data?.omittedDurationMs)
    : null;
  const totalDurationText =
    totalDurationMs !== null ? formatTimelineDuration(totalDurationMs, messages) : null;
  const totalDurationLabel =
    totalDurationText !== null
      ? hasActiveRun
        ? messages(msg`Total runtime: ${{ duration: totalDurationText }} (running)`)
        : messages(msg`Total runtime: ${{ duration: totalDurationText }}`)
      : undefined;

  const footerModel = resolveTimelineFooterModel(runs, thread);
  const footerProvider = providerEntryByInstanceId.get(footerModel.providerInstanceId) ?? null;
  const footerShowInstanceBadge =
    footerProvider !== null &&
    shouldShowInstanceBadge(footerProvider, providerEntryByInstanceId.values());
  const footerModelLabel = resolveTimelineModelLabel(footerModel.model, footerProvider, (model) =>
    getTriggerDisplayModelName(model, footerProvider?.driverKind),
  );

  const categoryLabel = (category: TimelineRunCategory): string => {
    switch (category) {
      case "running":
        return t("Running");
      case "waiting":
        return t("Waiting");
      case "queued":
        return t("Queued");
      case "completed":
        return t("Run completed");
      case "stopped":
        return t("Stopped");
      case "interrupted":
        return t("Interrupted");
      case "failed":
        return t("Failed");
      case "rolled_back":
        return t("Rolled back");
    }
  };

  return (
    <div
      data-testid="sidebar-hover-timeline"
      className="flex min-w-0 flex-col gap-1.5 border-t border-border/60 pt-2"
    >
      <div className="flex min-w-0 items-center justify-between gap-2 text-2xs">
        <span className="font-medium text-muted-foreground">{t("Timeline")}</span>
        {totalDurationText !== null ? (
          <span
            data-testid="sidebar-hover-timeline-total-duration"
            aria-label={totalDurationLabel}
            className={cn(
              "shrink-0 tabular-nums font-medium",
              hasActiveRun ? "text-info-foreground" : "text-foreground/85",
            )}
          >
            {totalDurationText}
          </span>
        ) : runs.length === 0 && (footerProvider || footerModelLabel) ? (
          <span
            data-testid="sidebar-hover-timeline-model"
            className="inline-flex min-w-0 items-center gap-1 text-foreground/75"
          >
            {footerProvider ? (
              <ProviderInstanceIcon
                driverKind={footerProvider.driverKind}
                displayName={
                  footerProvider.displayName ??
                  thread.runtime?.providerName ??
                  footerModel.providerInstanceId
                }
                accentColor={footerProvider.accentColor}
                acpRegistryAgentId={footerProvider.acpRegistryAgentId}
                acpRegistryIconUrl={footerProvider.acpRegistryIconUrl}
                showBadge={footerShowInstanceBadge && footerProvider.accentColor !== undefined}
                badgeContent="none"
                badgeClassName="h-2 min-w-2 px-0"
                iconClassName="size-3 shrink-0 opacity-70"
              />
            ) : null}
            <span className="min-w-0 truncate">
              {footerShowInstanceBadge && footerProvider
                ? `${footerModelLabel} · ${footerProvider.displayName}`
                : footerModelLabel}
            </span>
          </span>
        ) : null}
      </div>

      <div data-testid="sidebar-hover-timeline-scroll" className="max-h-56 overflow-y-auto pr-2">
        <ol className="relative flex flex-col gap-2 pl-3 before:absolute before:top-2 before:bottom-2 before:left-[3px] before:w-px before:bg-border">
          {settledAt ? (
            <li
              data-testid="sidebar-hover-timeline-settled"
              className="relative flex min-w-0 items-baseline justify-between gap-2 text-2xs"
            >
              <span
                aria-hidden
                className="absolute top-[5px] -left-3 size-[7px] rounded-full bg-muted-foreground/70"
              />
              <span className="truncate font-medium text-foreground/80">{t("Session ended")}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {formatTimelineTimestamp(settledAt, nowMs)}
              </span>
            </li>
          ) : null}

          {visibleRuns.map((run, index) => {
            const durationMs = computeTimelineRunDurationMs(run, nowMs);
            const roundLabel =
              run.ordinal !== null
                ? messages(msg`Run #${{ ordinal: run.ordinal }}`)
                : index === 0
                  ? t("Latest run")
                  : t("Run");
            const timeRange = formatTimelineTimeRange(
              run.startedAt,
              run.completedAt,
              run.requestedAt,
              nowMs,
            );
            const isActive = run.category === "running" || run.category === "waiting";
            const runModel = run.executedModel?.trim() || run.model.trim();
            const runProvider = providerEntryByInstanceId.get(run.providerInstanceId) ?? null;
            const runShowInstanceBadge =
              runProvider !== null &&
              shouldShowInstanceBadge(runProvider, providerEntryByInstanceId.values());
            const runModelLabel = runModel
              ? resolveTimelineModelLabel(runModel, runProvider, (model) =>
                  getTriggerDisplayModelName(model, runProvider?.driverKind),
                )
              : "";
            const runDisplayModel =
              runShowInstanceBadge && runProvider && runModelLabel
                ? `${runModelLabel} · ${runProvider.displayName}`
                : runModelLabel;
            return (
              <li
                key={run.id}
                data-testid="sidebar-hover-timeline-run"
                data-run-category={run.category}
                className="relative flex min-w-0 flex-col gap-0.5 text-2xs"
              >
                <span
                  aria-hidden
                  className={cn(
                    "absolute top-[5px] -left-3 size-[7px] rounded-full",
                    categoryDotClassName(run.category),
                  )}
                />
                <div className="flex min-w-0 items-baseline justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-medium text-foreground/85">{roundLabel}</span>
                    <span className={cn("shrink-0", categoryTextClassName(run.category))}>
                      {categoryLabel(run.category)}
                    </span>
                  </span>
                  {durationMs !== null ? (
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {isActive
                        ? messages(
                            msg`Elapsed ${{ duration: formatTimelineDuration(durationMs, messages) }}`,
                          )
                        : formatTimelineDuration(durationMs, messages)}
                    </span>
                  ) : null}
                </div>
                {timeRange || runProvider || runDisplayModel ? (
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-muted-foreground">
                    {timeRange ? <span className="shrink-0 tabular-nums">{timeRange}</span> : null}
                    {runProvider || runDisplayModel ? (
                      <span
                        data-testid={index === 0 ? "sidebar-hover-timeline-model" : undefined}
                        className="inline-flex min-w-0 items-center gap-1 text-foreground/70"
                      >
                        {runProvider ? (
                          <ProviderInstanceIcon
                            driverKind={runProvider.driverKind}
                            displayName={
                              runProvider.displayName ??
                              thread.runtime?.providerName ??
                              run.providerInstanceId
                            }
                            accentColor={runProvider.accentColor}
                            acpRegistryAgentId={runProvider.acpRegistryAgentId}
                            acpRegistryIconUrl={runProvider.acpRegistryIconUrl}
                            showBadge={
                              runShowInstanceBadge && runProvider.accentColor !== undefined
                            }
                            badgeContent="none"
                            badgeClassName="h-2 min-w-2 px-0"
                            iconClassName="size-2.5 shrink-0 opacity-70"
                          />
                        ) : null}
                        <span className="min-w-0 truncate">{runDisplayModel}</span>
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}

          {hiddenCount > 0 ? (
            <li className="relative flex min-w-0 items-center">
              <button
                type="button"
                data-testid="sidebar-hover-timeline-toggle-earlier"
                onClick={(event) => {
                  event.stopPropagation();
                  setExpanded(true);
                }}
                className="inline-flex cursor-pointer items-center gap-1 rounded-sm py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ChevronDownIcon aria-hidden className="size-3" />
                {messages(
                  msg`${plural(
                    { count: hiddenCount },
                    {
                      one: part`Show ${{ count: hiddenCount }} earlier run`,
                      other: part`Show ${{ count: hiddenCount }} earlier runs`,
                    },
                  )}`,
                )}
              </button>
            </li>
          ) : expanded && runs.length > TIMELINE_DEFAULT_VISIBLE_RUNS ? (
            <li className="relative flex min-w-0 items-center">
              <button
                type="button"
                data-testid="sidebar-hover-timeline-toggle-earlier"
                onClick={(event) => {
                  event.stopPropagation();
                  setExpanded(false);
                }}
                className="inline-flex cursor-pointer items-center gap-1 rounded-sm py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ChevronUpIcon aria-hidden className="size-3" />
                {t("Show fewer runs")}
              </button>
            </li>
          ) : null}

          <li
            data-testid="sidebar-hover-timeline-created"
            className="relative flex min-w-0 items-baseline justify-between gap-2 text-2xs"
          >
            <span
              aria-hidden
              className="absolute top-[5px] -left-3 size-[7px] rounded-full bg-border"
            />
            <span className="truncate text-muted-foreground">{t("Session created")}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {formatTimelineTimestamp(thread.createdAt, nowMs)}
            </span>
          </li>
        </ol>
        {totalCount > runs.length && expanded ? (
          <div className="pt-1 pl-3 text-2xs text-muted-foreground">
            {messages(
              msg`Showing latest ${{ count: runs.length }} of ${{ total: totalCount }} runs`,
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

const noopSubscribe = () => () => {};
