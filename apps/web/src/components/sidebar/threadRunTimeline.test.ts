import { describe, expect, it } from "vite-plus/test";
import { DateTime } from "effect";
import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import {
  buildLatestTimelineRunFromShell,
  classifyTimelineRunState,
  computeTimelineRunDurationMs,
  computeTimelineTotalDurationMs,
  formatTimelineDuration,
  formatTimelineTimeRange,
  formatTimelineTimestamp,
  mergeTimelineRuns,
  resolveHoverCardRepositories,
  resolveTimelineFooterModel,
  resolveTimelineSettledAt,
  timelineRunFromEntry,
} from "./threadRunTimeline";

import type { MessageResolver } from "../../i18n/messages";

const extractTemplate = ((input: unknown) => {
  if (typeof input === "string") return input;
  if (input && typeof input === "object") {
    return JSON.stringify(input);
  }
  return String(input);
}) as MessageResolver;

describe("classifyTimelineRunState", () => {
  it("distinguishes natural completion, user stop, interruption, and failure", () => {
    expect(classifyTimelineRunState({ status: "completed" })).toBe("completed");
    expect(classifyTimelineRunState({ status: "failed" })).toBe("failed");
    expect(classifyTimelineRunState({ status: "cancelled" })).toBe("stopped");
    expect(classifyTimelineRunState({ status: "interrupted", stopRequested: true })).toBe(
      "stopped",
    );
    expect(classifyTimelineRunState({ status: "interrupted", stopRequested: false })).toBe(
      "interrupted",
    );
    expect(classifyTimelineRunState({ status: "running" })).toBe("running");
    expect(classifyTimelineRunState({ status: "preparing" })).toBe("running");
    expect(classifyTimelineRunState({ status: "starting" })).toBe("running");
    expect(classifyTimelineRunState({ status: "waiting" })).toBe("waiting");
    expect(classifyTimelineRunState({ status: "queued" })).toBe("queued");
    expect(classifyTimelineRunState({ status: "rolled_back" })).toBe("rolled_back");
  });
});

describe("computeTimelineRunDurationMs", () => {
  it("uses startedAt to completedAt and excludes queued time", () => {
    expect(
      computeTimelineRunDurationMs(
        {
          category: "completed",
          startedAt: "2027-01-02T07:01:00.000Z",
          completedAt: "2027-01-02T07:03:18.000Z",
        },
        Date.parse("2027-01-02T07:10:00.000Z"),
      ),
    ).toBe(138_000);
  });

  it("returns live elapsed duration while running and null while queued", () => {
    expect(
      computeTimelineRunDurationMs(
        {
          category: "running",
          startedAt: "2027-01-02T07:00:00.000Z",
          completedAt: null,
        },
        Date.parse("2027-01-02T07:02:18.000Z"),
      ),
    ).toBe(138_000);
    expect(
      computeTimelineRunDurationMs(
        {
          category: "queued",
          startedAt: "2027-01-02T07:00:00.000Z",
          completedAt: null,
        },
        Date.parse("2027-01-02T07:02:18.000Z"),
      ),
    ).toBeNull();
  });
});

describe("computeTimelineTotalDurationMs", () => {
  it("sums all measurable run durations, live elapsed time, and omitted historical duration", () => {
    const nowMs = Date.parse("2027-01-02T07:10:00.000Z");
    expect(
      computeTimelineTotalDurationMs(
        [
          {
            category: "running",
            startedAt: "2027-01-02T07:09:15.000Z",
            completedAt: null,
          },
          {
            category: "completed",
            startedAt: "2027-01-02T07:05:00.000Z",
            completedAt: "2027-01-02T07:06:08.000Z",
          },
          {
            category: "stopped",
            startedAt: "2027-01-02T07:03:00.000Z",
            completedAt: "2027-01-02T07:03:32.000Z",
          },
          {
            category: "queued",
            startedAt: "2027-01-02T07:02:00.000Z",
            completedAt: null,
          },
        ],
        nowMs,
        15_000,
      ),
    ).toBe(45_000 + 68_000 + 32_000 + 15_000);
  });

  it("returns null when no run has a measurable duration and preserves 0ms measured runs", () => {
    const nowMs = Date.parse("2027-01-02T07:10:00.000Z");
    expect(
      computeTimelineTotalDurationMs(
        [
          { category: "queued", startedAt: null, completedAt: null },
          { category: "stopped", startedAt: "2027-01-02T07:05:00.000Z", completedAt: null },
        ],
        nowMs,
      ),
    ).toBeNull();
    expect(
      computeTimelineTotalDurationMs(
        [
          {
            category: "completed",
            startedAt: "2027-01-02T07:05:00.000Z",
            completedAt: "2027-01-02T07:05:00.000Z",
          },
        ],
        nowMs,
      ),
    ).toBe(0);
    expect(computeTimelineTotalDurationMs([], nowMs, 90_000)).toBe(90_000);
  });
});

describe("formatTimelineTimestamp", () => {
  it("formats same-day timestamps as HH:mm:ss and cross-day timestamps as MM-DD HH:mm:ss", () => {
    const now = new Date(2027, 0, 2, 16, 0, 0).getTime();
    const sameDay = new Date(2027, 0, 2, 15, 4, 9).toISOString();
    const previousDay = new Date(2026, 11, 30, 15, 4, 0).toISOString();
    expect(formatTimelineTimestamp(sameDay, now)).toBe("15:04:09");
    expect(formatTimelineTimestamp(previousDay, now)).toBe("12-30 15:04:00");
    expect(formatTimelineTimestamp(null, now)).toBeNull();
  });

  it("omits repeated MM-DD when start and end fall on the same earlier day", () => {
    const now = new Date(2027, 0, 2, 16, 0, 0).getTime();
    const s1 = new Date(2026, 11, 30, 15, 4, 5).toISOString();
    const e1 = new Date(2026, 11, 30, 15, 6, 15).toISOString();
    expect(formatTimelineTimeRange(s1, e1, null, now)).toBe("12-30 15:04:05 – 15:06:15");
    const e2 = new Date(2026, 11, 31, 0, 2, 0).toISOString();
    expect(formatTimelineTimeRange(s1, e2, null, now)).toBe("12-30 15:04:05 – 12-31 00:02:00");
  });
});

describe("formatTimelineDuration", () => {
  it("formats seconds, minutes+seconds, exact minutes, and hours+minutes", () => {
    expect(formatTimelineDuration(42_000, extractTemplate)).toContain("42");
    expect(formatTimelineDuration(120_000, extractTemplate)).toContain("2");
    expect(formatTimelineDuration(138_000, extractTemplate)).toContain("2");
    expect(formatTimelineDuration(138_000, extractTemplate)).toContain("18");
    expect(formatTimelineDuration(3_900_000, extractTemplate)).toContain("1");
    expect(formatTimelineDuration(3_900_000, extractTemplate)).toContain("5");
  });
});

describe("mergeTimelineRuns and footer model resolution", () => {
  const providerInstanceId = ProviderInstanceId.make("codex_default");

  const makeEntry = (overrides: {
    id: string;
    ordinal: number;
    status: "completed" | "failed" | "interrupted" | "running";
    model?: string;
    executedModel?: string;
    stopRequested?: boolean;
  }) =>
    timelineRunFromEntry({
      id: RunId.make(overrides.id),
      ordinal: overrides.ordinal,
      status: overrides.status,
      providerInstanceId,
      model: overrides.model ?? "gpt-5",
      ...(overrides.executedModel ? { executedModel: overrides.executedModel } : {}),
      requestedAt: DateTime.makeUnsafe("2027-01-02T07:00:00.000Z"),
      startedAt: DateTime.makeUnsafe("2027-01-02T07:00:05.000Z"),
      completedAt:
        overrides.status === "running" ? null : DateTime.makeUnsafe("2027-01-02T07:01:05.000Z"),
      ...(overrides.stopRequested ? { stopRequested: true } : {}),
    });

  it("overlays live shell status and prepends brand-new runs ahead of cached history", () => {
    const cached = [
      makeEntry({ id: "run-2", ordinal: 2, status: "running", executedModel: "gpt-5-mini" }),
      makeEntry({ id: "run-1", ordinal: 1, status: "completed" }),
    ];
    const shellUpdated = {
      ...makeEntry({ id: "run-2", ordinal: 2, status: "interrupted", stopRequested: true }),
      ordinal: null,
    };
    const merged = mergeTimelineRuns(cached, shellUpdated);
    expect(merged[0]?.id).toBe("run-2");
    expect(merged[0]?.category).toBe("stopped");
    expect(merged[0]?.executedModel).toBe("gpt-5-mini");

    const shellNew = {
      ...makeEntry({ id: "run-3", ordinal: 3, status: "running" }),
      ordinal: null,
    };
    const prepended = mergeTimelineRuns(cached, shellNew);
    expect(prepended.map((run) => run.id)).toEqual(["run-3", "run-2", "run-1"]);
  });

  it("prefers executedModel over configured model and falls back to thread selection", () => {
    const thread = {
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5-fallback" },
      providerInstanceId,
      runtime: null,
    } as Pick<EnvironmentThreadShell, "modelSelection" | "providerInstanceId" | "runtime">;

    expect(
      resolveTimelineFooterModel(
        [makeEntry({ id: "run-1", ordinal: 1, status: "completed", executedModel: "gpt-5-real" })],
        thread,
      ),
    ).toEqual({
      providerInstanceId,
      model: "gpt-5-real",
      isExecutedModel: true,
    });

    expect(
      resolveTimelineFooterModel(
        [makeEntry({ id: "run-1", ordinal: 1, status: "completed", model: "gpt-5-config" })],
        thread,
      ),
    ).toEqual({
      providerInstanceId,
      model: "gpt-5-config",
      isExecutedModel: false,
    });

    expect(resolveTimelineFooterModel([], thread)).toEqual({
      providerInstanceId,
      model: "gpt-5-fallback",
      isExecutedModel: false,
    });
  });

  it("builds a zero-blocking summary run and settled timestamp from the thread shell", () => {
    const thread = {
      latestRun: {
        runId: RunId.make("run-latest"),
        status: "interrupted",
        requestedAt: "2027-01-02T07:00:00.000Z",
        startedAt: "2027-01-02T07:00:05.000Z",
        completedAt: "2027-01-02T07:01:05.000Z",
        assistantMessageId: null,
      },
      runtime: null,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      settledAt: "2027-01-02T07:05:00.000Z",
      settledOverride: "settled",
      source: {
        id: ThreadId.make("thread-1"),
        environmentId: EnvironmentId.make("env-1"),
        activeRunId: null,
        latestRunId: RunId.make("run-latest"),
        latestRunStopRequested: true,
      },
    } as unknown as EnvironmentThreadShell;

    const latest = buildLatestTimelineRunFromShell(thread);
    expect(latest?.category).toBe("stopped");
    expect(latest?.startedAt).toBe("2027-01-02T07:00:05.000Z");
    expect(resolveTimelineSettledAt(thread)).toBe("2027-01-02T07:05:00.000Z");
    expect(resolveTimelineSettledAt({ ...thread, settledOverride: "active" })).toBeNull();
  });

  it("does not apply another run's activityRunStatus to a queued or completed latestRun", () => {
    const queuedFollowup = {
      latestRun: {
        runId: RunId.make("run-2"),
        status: "queued",
        requestedAt: "2027-01-02T07:02:00.000Z",
        startedAt: null,
        completedAt: null,
        assistantMessageId: null,
      },
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-1"),
        providerInstanceId,
        providerName: null,
        lastError: null,
        updatedAt: "2027-01-02T07:02:00.000Z",
      },
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      source: {
        id: ThreadId.make("thread-2"),
        environmentId: EnvironmentId.make("env-1"),
        activeRunId: RunId.make("run-1"),
        latestRunId: RunId.make("run-2"),
        activityRunStatus: "running",
        activityRunStartedAt: DateTime.makeUnsafe("2027-01-02T07:00:00.000Z"),
      },
    } as unknown as EnvironmentThreadShell;

    const queuedSummary = buildLatestTimelineRunFromShell(queuedFollowup);
    expect(queuedSummary?.category).toBe("queued");
    expect(queuedSummary?.startedAt).toBeNull();

    const completedWithSubagentActivity = {
      ...queuedFollowup,
      latestRun: {
        ...queuedFollowup.latestRun,
        runId: RunId.make("run-1"),
        status: "completed",
        startedAt: "2027-01-02T07:00:05.000Z",
        completedAt: "2027-01-02T07:01:05.000Z",
      },
      source: {
        ...queuedFollowup.source,
        activeRunId: null,
        latestRunId: RunId.make("run-1"),
        activityRunStatus: "running",
      },
    } as unknown as EnvironmentThreadShell;
    expect(buildLatestTimelineRunFromShell(completedWithSubagentActivity)?.category).toBe(
      "completed",
    );
  });
});

describe("resolveHoverCardRepositories", () => {
  it("deduplicates workspace resources and falls back cleanly for single-repo or scratch threads", () => {
    expect(
      resolveHoverCardRepositories({
        thread: {
          worktreePath: "/worktrees/t3code",
          workspace: {
            resources: [
              { name: "t3code", checkoutRoot: "/repos/t3code" },
              { name: "T3code", checkoutRoot: "/repos/t3code-copy" },
              { name: "docs", checkoutRoot: "/repos/docs" },
            ],
          } as unknown as EnvironmentThreadShell["workspace"],
        },
        project: { workspaceRoot: "/repos/t3code", isScratch: false },
      }),
    ).toEqual(["t3code", "docs"]);

    expect(
      resolveHoverCardRepositories({
        thread: {
          worktreePath: "/Users/me/.t3/worktrees/lg-ae1a998c-0e156ee6e8b51a5d",
          workspace: undefined,
        },
        project: { workspaceRoot: "/repos/t3code", isScratch: false },
      }),
    ).toEqual(["t3code"]);

    expect(
      resolveHoverCardRepositories({
        thread: { worktreePath: "/Users/me/.t3/worktrees/abc/fallback-repo", workspace: undefined },
        project: null,
      }),
    ).toEqual(["fallback-repo"]);

    expect(
      resolveHoverCardRepositories({
        thread: { worktreePath: null, workspace: undefined },
        project: { workspaceRoot: "/repos/scratch", isScratch: true },
      }),
    ).toEqual([]);
  });
});
