import { formatModelSlugName } from "@t3tools/shared/model";
import type {
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadRunTimelineEntry,
  ProviderInstanceId,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { DateTime } from "effect";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { formatWorktreePathForDisplay } from "../../worktreeCleanup";

export const TIMELINE_DEFAULT_VISIBLE_RUNS = 3;
export const TIMELINE_HISTORY_LIMIT = 100;
export const TIMELINE_FETCH_DWELL_MS = 250;

export type TimelineRunCategory =
  | "running"
  | "waiting"
  | "queued"
  | "completed"
  | "stopped"
  | "interrupted"
  | "failed"
  | "rolled_back";

export interface ThreadTimelineRun {
  readonly id: string;
  readonly ordinal: number | null;
  readonly status: OrchestrationV2RunStatus;
  readonly category: TimelineRunCategory;
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly executedModel?: string | undefined;
  readonly requestedAt: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly stopRequested: boolean;
}

export interface TimelineFooterModel {
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly isExecutedModel: boolean;
}

export function classifyTimelineRunState(input: {
  readonly status: OrchestrationV2RunStatus;
  readonly stopRequested?: boolean | undefined;
}): TimelineRunCategory {
  switch (input.status) {
    case "preparing":
    case "starting":
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "queued":
      return "queued";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "stopped";
    case "interrupted":
      return input.stopRequested ? "stopped" : "interrupted";
    case "rolled_back":
      return "rolled_back";
  }
}

export function computeTimelineRunDurationMs(
  run: Pick<ThreadTimelineRun, "startedAt" | "completedAt" | "category">,
  nowMs: number,
): number | null {
  if (run.category === "queued" || run.startedAt === null) return null;
  const startedMs = Date.parse(run.startedAt);
  if (!Number.isFinite(startedMs)) return null;
  if (run.completedAt !== null) {
    const completedMs = Date.parse(run.completedAt);
    if (!Number.isFinite(completedMs)) return null;
    return Math.max(0, completedMs - startedMs);
  }
  if (run.category === "running" || run.category === "waiting") {
    return Math.max(0, nowMs - startedMs);
  }
  return null;
}

export function computeTimelineTotalDurationMs(
  runs: ReadonlyArray<Pick<ThreadTimelineRun, "startedAt" | "completedAt" | "category">>,
  nowMs: number,
  omittedDurationMs = 0,
): number | null {
  const safeOmittedMs =
    Number.isFinite(omittedDurationMs) && omittedDurationMs > 0 ? omittedDurationMs : 0;
  let totalMs = safeOmittedMs;
  let measured = safeOmittedMs > 0;
  for (const run of runs) {
    const durationMs = computeTimelineRunDurationMs(run, nowMs);
    if (durationMs === null) continue;
    totalMs += durationMs;
    measured = true;
  }
  return measured ? totalMs : null;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Local clock format: `HH:mm:ss` on the same calendar day as `nowMs`, else `MM-DD HH:mm:ss`. */
export function formatTimelineTimestamp(iso: string | null, nowMs: number): string | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  const now = new Date(nowMs);
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return time;
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${time}`;
}

/** Formats a run's start/end pair, avoiding a repeated `MM-DD` when both fall on the same earlier day. */
export function formatTimelineTimeRange(
  startedAt: string | null,
  completedAt: string | null,
  requestedAt: string | null,
  nowMs: number,
): string | null {
  const startLabel = formatTimelineTimestamp(startedAt, nowMs);
  const endLabel = formatTimelineTimestamp(completedAt, nowMs);
  if (startLabel && endLabel && startedAt && completedAt) {
    const startDate = new Date(Date.parse(startedAt));
    const endDate = new Date(Date.parse(completedAt));
    const sameCalendarDay =
      startDate.getFullYear() === endDate.getFullYear() &&
      startDate.getMonth() === endDate.getMonth() &&
      startDate.getDate() === endDate.getDate();
    if (sameCalendarDay) {
      const endTime = `${pad2(endDate.getHours())}:${pad2(endDate.getMinutes())}:${pad2(endDate.getSeconds())}`;
      return `${startLabel} – ${endTime}`;
    }
    return `${startLabel} – ${endLabel}`;
  }
  return endLabel ?? startLabel ?? formatTimelineTimestamp(requestedAt, nowMs);
}

export function formatTimelineDuration(elapsedMs: number, resolve: MessageResolver): string {
  const totalSeconds = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
  if (totalSeconds < 60) {
    return resolve(msg`${{ seconds: totalSeconds }}s`);
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds === 0
      ? resolve(msg`${{ minutes: totalMinutes }}m`)
      : resolve(msg`${{ minutes: totalMinutes }}m ${{ seconds }}s`);
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? resolve(msg`${{ hours }}h`) : resolve(msg`${{ hours }}h ${{ minutes }}m`);
}

function formatUtcIso(value: DateTime.Utc | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return DateTime.formatIso(value);
}

export function timelineRunFromEntry(
  entry: OrchestrationV2ThreadRunTimelineEntry,
): ThreadTimelineRun {
  const stopRequested = entry.stopRequested === true;
  return {
    id: entry.id,
    ordinal: entry.ordinal,
    status: entry.status,
    category: classifyTimelineRunState({ status: entry.status, stopRequested }),
    providerInstanceId: entry.providerInstanceId,
    model: entry.model,
    ...(entry.executedModel ? { executedModel: entry.executedModel } : {}),
    requestedAt: formatUtcIso(entry.requestedAt),
    startedAt: formatUtcIso(entry.startedAt),
    completedAt: formatUtcIso(entry.completedAt),
    stopRequested,
  };
}

export function buildLatestTimelineRunFromShell(
  thread: Pick<
    EnvironmentThreadShell,
    "latestRun" | "runtime" | "modelSelection" | "providerInstanceId" | "source"
  >,
): ThreadTimelineRun | null {
  const summary = thread.latestRun;
  const activeRunId =
    thread.source.activeRunId !== undefined
      ? thread.source.activeRunId
      : (thread.runtime?.activeRunId ?? null);
  const runId = summary?.runId ?? activeRunId ?? thread.source.latestRunId ?? null;
  if (runId === null) return null;

  const isActiveRun = activeRunId !== null && activeRunId === runId;
  const activityStatus = isActiveRun ? (thread.source.activityRunStatus ?? null) : null;
  const rawStatus: OrchestrationV2RunStatus | null =
    activityStatus ??
    summary?.status ??
    (isActiveRun && thread.runtime && thread.runtime.status !== "idle"
      ? thread.runtime.status
      : null);
  if (rawStatus === null) return null;

  const stopRequested = thread.source.latestRunStopRequested === true;
  const startedAt =
    (isActiveRun ? formatUtcIso(thread.source.activityRunStartedAt) : null) ??
    summary?.startedAt ??
    formatUtcIso(thread.source.latestRunStartedAt) ??
    null;
  const completedAt =
    summary?.completedAt ?? formatUtcIso(thread.source.latestRunCompletedAt) ?? null;
  const requestedAt = summary?.requestedAt ?? null;
  const providerInstanceId =
    thread.runtime?.providerInstanceId ??
    thread.modelSelection.instanceId ??
    thread.providerInstanceId;

  return {
    id: runId,
    ordinal: null,
    status: rawStatus,
    category: classifyTimelineRunState({ status: rawStatus, stopRequested }),
    providerInstanceId,
    model: thread.modelSelection.model,
    requestedAt,
    startedAt,
    completedAt,
    stopRequested,
  };
}

/**
 * Merges fetched historical runs (ordered newest-first) with the live shell summary run so the
 * latest status, start/stop time, and active duration stay instant even before refetch completes.
 */
export function mergeTimelineRuns(
  fetched: ReadonlyArray<ThreadTimelineRun>,
  shellLatest: ThreadTimelineRun | null,
): ReadonlyArray<ThreadTimelineRun> {
  if (fetched.length === 0) {
    return shellLatest ? [shellLatest] : [];
  }
  if (!shellLatest) return fetched;

  const index = fetched.findIndex((run) => run.id === shellLatest.id);
  if (index === -1) {
    return [shellLatest, ...fetched];
  }
  const existing = fetched[index]!;
  const stopRequested = existing.stopRequested || shellLatest.stopRequested;
  const status = shellLatest.status;
  const merged: ThreadTimelineRun = {
    ...existing,
    status,
    category: classifyTimelineRunState({ status, stopRequested }),
    startedAt: shellLatest.startedAt ?? existing.startedAt,
    completedAt: shellLatest.completedAt ?? existing.completedAt,
    requestedAt: existing.requestedAt ?? shellLatest.requestedAt,
    stopRequested,
  };
  const next = [...fetched];
  next[index] = merged;
  return next;
}

export function resolveTimelineSettledAt(
  thread: Pick<EnvironmentThreadShell, "settledAt" | "settledOverride">,
): string | null {
  if (thread.settledOverride === "active") return null;
  return thread.settledAt;
}

export function resolveTimelineFooterModel(
  runs: ReadonlyArray<ThreadTimelineRun>,
  thread: Pick<EnvironmentThreadShell, "modelSelection" | "providerInstanceId" | "runtime">,
): TimelineFooterModel {
  const latestWithModel = runs.find(
    (run) =>
      (run.executedModel !== undefined && run.executedModel.trim().length > 0) ||
      run.model.trim().length > 0,
  );
  if (latestWithModel) {
    const executed = latestWithModel.executedModel?.trim();
    if (executed) {
      return {
        providerInstanceId: latestWithModel.providerInstanceId,
        model: executed,
        isExecutedModel: true,
      };
    }
    return {
      providerInstanceId: latestWithModel.providerInstanceId,
      model: latestWithModel.model.trim(),
      isExecutedModel: false,
    };
  }
  return {
    providerInstanceId:
      thread.runtime?.providerInstanceId ??
      thread.modelSelection.instanceId ??
      thread.providerInstanceId,
    model: thread.modelSelection.model,
    isExecutedModel: false,
  };
}

export function resolveTimelineModelLabel(
  model: string,
  providerEntry: {
    readonly driverKind: string;
    readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
  } | null,
  formatTriggerName: (model: { readonly slug: string; readonly name: string }) => string,
): string {
  const trimmed = model.trim();
  if (!trimmed) return "";
  const match = providerEntry?.models.find((candidate) => candidate.slug === trimmed);
  return match ? formatTriggerName(match) : formatModelSlugName(trimmed);
}

/**
 * Deduplicated repository names for the hover card's combined project/tag + repository row.
 */
export function resolveHoverCardRepositories(input: {
  readonly thread: Pick<EnvironmentThreadShell, "workspace" | "worktreePath">;
  readonly project: { readonly workspaceRoot?: string | null; readonly isScratch?: boolean } | null;
}): ReadonlyArray<string> {
  const { thread, project } = input;
  const seen = new Set<string>();
  const names: Array<string> = [];
  const push = (raw: string | null | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const label = formatWorktreePathForDisplay(trimmed);
    const key = label.toLowerCase();
    if (!label || seen.has(key)) return;
    seen.add(key);
    names.push(label);
  };

  if (thread.workspace && thread.workspace.resources.length > 0) {
    for (const resource of thread.workspace.resources) {
      push(resource.name || resource.checkoutRoot);
    }
    return names;
  }
  if (project?.isScratch) return names;
  if (project?.workspaceRoot?.trim()) {
    push(project.workspaceRoot);
    return names;
  }
  if (thread.worktreePath?.trim()) {
    push(thread.worktreePath);
  }
  return names;
}
