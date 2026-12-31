import {
  TurnItemId,
  NodeId,
  MessageId,
  ProviderThreadId,
  ProviderSessionId,
  ProviderDriverKind,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  type OrchestrationV2RunStatus,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2PendingBackgroundTask,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ExecutionNode,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { usageLimitBlockedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { translateUi } from "@t3tools/shared/uiLocale";
import { mSource } from "gt-i18n";
import { createMessages } from "gt-i18n/internal";
import { describe, expect, it } from "vite-plus/test";

import { v2Projection } from "./orchestrationV2TestFixtures.ts";
import {
  canResumeThread,
  compactBackgroundWorkLabels,
  deriveLatestThreadRun,
  deriveResumableRunId,
  deriveThreadActivityRun,
  deriveThreadRuntime,
  isBackgroundWorkStopPending,
  presentPendingBackgroundWork,
  presentRunStop,
  splitPendingBackgroundWork,
  threadRuntimeHasInterruptibleRun,
  deriveReportedModelSelection,
  deriveProviderSubagentStatus,
  deriveProviderExtensionStatuses,
  deriveRunlessWorkStartedAt,
  formatModelSelectionEffort,
  formatSubagentEffort,
  readSelectedEffortValue,
} from "./threadExecution.ts";
import { createModelCapabilities, createModelSelection } from "@t3tools/shared/model";

const now = DateTime.makeUnsafe("2026-07-28T10:00:00.000Z");

const expectNoRawPlaceholders = (text: string) =>
  expect(text).not.toMatch(/\{(?:items|last|first|rest|tasks|count)\}/u);

function request(
  id: string,
  status: OrchestrationV2RuntimeRequest["status"],
): OrchestrationV2RuntimeRequest {
  return {
    id: RuntimeRequestId.make(id),
    nodeId: NodeId.make(`node-${id}`),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status,
    responseCapability: { type: "not_resumable", reason: "Session ended." },
    createdAt: now,
    resolvedAt: status === "pending" ? null : now,
  };
}

function run(id: string, ordinal: number, status: OrchestrationV2RunStatus) {
  return {
    id: RunId.make(id),
    threadId: v2Projection.thread.id,
    ordinal,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message-${id}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: status === "queued" ? null : now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

describe("thread execution presentation", () => {
  it("reports output throughput only for completed provider turns with measured usage", () => {
    const attemptId = RunAttemptId.make("throughput-attempt");
    const completed = {
      ...run("throughput", 1, "completed"),
      activeAttemptId: attemptId,
      completedAt: DateTime.makeUnsafe("2026-07-28T10:00:02.500Z"),
    };
    const turn = {
      id: ProviderTurnId.make("throughput-turn"),
      providerThreadId: ProviderThreadId.make("throughput-thread"),
      nodeId: NodeId.make("throughput-node"),
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status: "completed" as const,
      startedAt: now,
      completedAt: DateTime.makeUnsafe("2026-07-28T10:00:02.500Z"),
      turnTokenUsage: {
        usageScope: "main_agent" as const,
        usageStatus: "complete" as const,
        hasSubagents: true,
        inputTokens: 1_000,
        outputTokens: 125,
        reasoningTokens: 25,
        otherUsage: { inputTokens: 200, outputTokens: 50 },
      },
    };
    const projection = { ...v2Projection, runs: [completed] };
    const speed = (providerTurns: typeof v2Projection.providerTurns) =>
      deriveThreadActivityRun({ ...projection, providerTurns })?.latestCompletedOutputSpeed
        ?.tokensPerSecond;
    expect(speed([turn])).toBe(50);
    expect(
      deriveThreadActivityRun({
        ...projection,
        providerTurns: [
          {
            ...turn,
            turnTokenUsage: {
              ...turn.turnTokenUsage,
              generationOutputTokens: 120,
              generationDurationMs: 1_000,
            },
          },
        ],
      })?.latestCompletedOutputSpeed,
    ).toEqual({
      runId: completed.id,
      tokensPerSecond: 50,
      generationTokensPerSecond: 120,
    });
    // Native generation metrics still surface when ACP final usage is unavailable.
    expect(
      deriveThreadActivityRun({
        ...projection,
        providerTurns: [
          {
            ...turn,
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "unavailable",
              hasSubagents: false,
              generationOutputTokens: 120,
              generationDurationMs: 1_000,
            },
          },
        ],
      })?.latestCompletedOutputSpeed,
    ).toEqual({
      runId: completed.id,
      generationTokensPerSecond: 120,
    });
    expect(speed([{ ...turn, completedAt: now }])).toBeUndefined();
    expect(speed([{ ...turn, status: "failed" }])).toBeUndefined();
    expect(speed([{ ...turn, runAttemptId: RunAttemptId.make("other") }])).toBeUndefined();
    expect(
      speed([{ ...turn, turnTokenUsage: { ...turn.turnTokenUsage, localCommand: true } }]),
    ).toBeUndefined();
    expect(
      speed([{ ...turn, turnTokenUsage: { ...turn.turnTokenUsage, usageStatus: "partial" } }]),
    ).toBeUndefined();
    const earlierAttempt = RunAttemptId.make("earlier-completion");
    const earlierTurn = {
      ...turn,
      id: ProviderTurnId.make("earlier-turn"),
      runAttemptId: earlierAttempt,
      completedAt: DateTime.makeUnsafe("2026-07-28T10:00:01.000Z"),
    };
    const outOfOrder = {
      ...projection,
      runs: [
        completed,
        {
          ...run("started-first", 2, "completed"),
          activeAttemptId: earlierAttempt,
          completedAt: earlierTurn.completedAt,
        },
      ],
      providerTurns: [turn, earlierTurn],
    };
    expect(deriveThreadActivityRun(outOfOrder)).toMatchObject({
      runId: RunId.make("started-first"),
      latestCompletedOutputSpeed: { runId: completed.id, tokensPerSecond: 50 },
    });
    expect(
      deriveThreadActivityRun({ ...outOfOrder, providerTurns: [earlierTurn] })
        ?.latestCompletedOutputSpeed,
    ).toBeUndefined();
    for (const status of ["failed", "interrupted", "rolled_back"] as const) {
      const ended = {
        ...run("ended", 3, status),
        completedAt: DateTime.makeUnsafe("2026-07-28T10:00:03.500Z"),
      };
      expect(
        deriveThreadActivityRun({ ...outOfOrder, runs: [...outOfOrder.runs, ended] })
          ?.latestCompletedOutputSpeed,
      ).toBeUndefined();
    }
    expect(
      deriveThreadActivityRun({
        ...outOfOrder,
        runs: [...outOfOrder.runs, run("active", 3, "running")],
      })?.latestCompletedOutputSpeed,
    ).toBeUndefined();
  });

  it("derives live output speed from the active turn's cumulative usage sample", () => {
    const attemptId = RunAttemptId.make("live-speed-attempt");
    const active = { ...run("live-speed", 1, "running"), activeAttemptId: attemptId };
    const turn = {
      id: ProviderTurnId.make("live-speed-turn"),
      providerThreadId: ProviderThreadId.make("live-speed-thread"),
      nodeId: NodeId.make("live-speed-node"),
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: now,
      completedAt: null,
    };
    const usage = {
      usedTokens: 1_000,
      outputTokens: 50,
      updatedAt: "2026-07-28T10:00:02.500Z",
    };
    const speed = (providerTurn: (typeof v2Projection.providerTurns)[number]) =>
      deriveThreadActivityRun({
        ...v2Projection,
        runs: [active],
        providerTurns: [providerTurn],
      })?.runningOutputTokensPerSecond;
    expect(speed({ ...turn, tokenUsage: usage })).toBeUndefined();
    expect(speed({ ...turn, tokenUsage: { ...usage, turnOutputTokens: 0 } })).toBeUndefined();
    expect(speed({ ...turn, tokenUsage: { ...usage, turnOutputTokens: 125 } })).toBe(50);
    const activeWithGenAndQuiet = deriveThreadActivityRun({
      ...v2Projection,
      runs: [active],
      providerTurns: [
        {
          ...turn,
          upstreamQuietSince: DateTime.makeUnsafe("2026-07-28T10:00:01.000Z"),
          tokenUsage: {
            ...usage,
            turnOutputTokens: 125,
            turnGenerationOutputTokens: 100,
            turnGenerationDurationMs: 1_000,
          },
        },
      ],
    });
    expect(activeWithGenAndQuiet?.runningOutputTokensPerSecond).toBe(50);
    expect(activeWithGenAndQuiet?.runningGenerationTokensPerSecond).toBe(100);
    expect(activeWithGenAndQuiet?.upstreamQuietSince).toBe("2026-07-28T10:00:01.000Z");
    const completedTurnSummary = deriveThreadActivityRun({
      ...v2Projection,
      runs: [active],
      providerTurns: [
        {
          ...turn,
          status: "completed",
          completedAt: DateTime.makeUnsafe(usage.updatedAt),
          upstreamQuietSince: DateTime.makeUnsafe("2026-07-28T10:00:01.000Z"),
          tokenUsage: {
            ...usage,
            turnOutputTokens: 125,
            turnGenerationOutputTokens: 100,
            turnGenerationDurationMs: 1_000,
          },
        },
      ],
    });
    expect(completedTurnSummary?.runningOutputTokensPerSecond).toBeUndefined();
    expect(completedTurnSummary?.runningGenerationTokensPerSecond).toBeUndefined();
    expect(completedTurnSummary?.upstreamQuietSince).toBeUndefined();
  });

  it("shows extension statuses only from the selected provider's current live session", () => {
    const instanceId = v2Projection.thread.modelSelection.instanceId;
    const providerThreadId = ProviderThreadId.make("native-status-thread");
    const sessionId = ProviderSessionId.make("native-status-session");
    const statuses = [{ key: "watch", text: "Watching" }];
    const projection = {
      thread: { ...v2Projection.thread, activeProviderThreadId: providerThreadId },
      providerThreads: [
        { id: providerThreadId, providerSessionId: sessionId, providerInstanceId: instanceId },
      ],
      providerSessions: [
        {
          id: sessionId,
          providerInstanceId: instanceId,
          status: "ready" as const,
          extensionStatuses: statuses,
        },
      ],
    };
    expect(deriveProviderExtensionStatuses(projection)).toEqual(statuses);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [
          ...projection.providerSessions,
          {
            ...projection.providerSessions[0]!,
            id: ProviderSessionId.make("unrelated"),
            extensionStatuses: [{ key: "wrong", text: "Wrong session" }],
          },
        ],
      }),
    ).toEqual(statuses);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [{ ...projection.providerSessions[0]!, status: "stopped" }],
      }),
    ).toEqual([]);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [{ ...projection.providerSessions[0]!, status: "error" }],
      }),
    ).toEqual(statuses);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [
          { ...projection.providerSessions[0]!, status: "error", extensionStatuses: [] },
        ],
      }),
    ).toEqual([]);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        providerSessions: [{ ...projection.providerSessions[0]!, extensionStatuses: undefined }],
      }),
    ).toEqual([]);
    expect(
      deriveProviderExtensionStatuses({
        ...projection,
        thread: {
          ...projection.thread,
          modelSelection: { instanceId: ProviderInstanceId.make("other"), model: "default" },
        },
      }),
    ).toEqual([]);
    expect(deriveProviderExtensionStatuses(null)).toEqual([]);
  });

  it("derives the current root failure without inheriting errors from children or previous runs", () => {
    const failed = { ...run("limited", 1, "failed"), rootNodeId: NodeId.make("root") };
    const item = {
      id: TurnItemId.make("limit-error"),
      threadId: v2Projection.thread.id,
      runId: failed.id,
      nodeId: failed.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "error" as const,
      status: "failed" as const,
      title: "Usage limit reached",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      failure: {
        class: "usage_limit" as const,
        message: "Plan limit reached",
        code: "usageLimitExceeded",
        retryable: null,
      },
    };
    const projection = { ...v2Projection, runs: [failed], turnItems: [item] };
    expect(deriveThreadRuntime(projection)).toMatchObject({
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit",
      lastErrorSource: "limit-error@2026-07-28T10:00:00.000Z",
    });
    // A retried run fails again through the same item, so only its failure time tells it apart.
    const later = DateTime.makeUnsafe("2026-07-28T10:05:00.000Z");
    const source = (input: Partial<Parameters<typeof deriveThreadRuntime>[0]>) =>
      deriveThreadRuntime({ ...projection, ...input })?.lastErrorSource;
    expect(source({ turnItems: [{ ...item, completedAt: later, updatedAt: later }] })).toBe(
      "limit-error@2026-07-28T10:05:00.000Z",
    );
    expect(source({ turnItems: [{ ...item, updatedAt: later }] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    const session = (lastError: string) => ({
      id: ProviderSessionId.make("failed-session"),
      driver: ProviderDriverKind.make("pi"),
      providerInstanceId: v2Projection.thread.providerInstanceId,
      status: "error" as const,
      cwd: "/repo",
      model: null,
      capabilities: {} as never,
      createdAt: now,
      updatedAt: later,
      lastError,
    });
    // A session that repeats the failure keeps its source, whatever the session's own updates.
    expect(source({ providerSessions: [session("Plan limit reached")] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    // Otherwise a session error belongs to the latest ended run, kept while a newer run starts.
    const ended = { ...failed, completedAt: now };
    const starting = [ended, run("next", 2, "starting")];
    expect(source({ runs: [ended], providerSessions: [session("Session failed")] })).toBe(
      "limited@2026-07-28T10:00:00.000Z",
    );
    expect(source({ runs: starting, providerSessions: [session("Session failed")] })).toBe(
      "limited@2026-07-28T10:00:00.000Z",
    );
    expect(source({ runs: starting, providerSessions: [session("Plan limit reached")] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(failed.id);
    expect(
      deriveThreadRuntime({
        ...projection,
        turnItems: [{ ...item, nodeId: NodeId.make("child") }],
      }),
    ).toMatchObject({ lastError: null, lastErrorClass: null });
    expect(
      deriveThreadRuntime({
        ...projection,
        runs: [{ ...failed, rootNodeId: NodeId.make("new-root") }],
      }),
    ).toMatchObject({ lastError: null, lastErrorClass: null });
    expect(
      deriveThreadRuntime({ ...projection, runs: [failed, run("new", 2, "running")] }),
    ).toMatchObject({ status: "running", lastError: null, lastErrorClass: null });
  });

  it.each([
    {
      name: "a provider without native resume",
      nativeResume: false,
      delivered: true,
      resumes: false,
    },
    { name: "an undelivered message", nativeResume: false, delivered: false, resumes: true },
    { name: "a provider with native resume", nativeResume: true, delivered: true, resumes: true },
    {
      name: "a session from an older server",
      nativeResume: undefined,
      delivered: true,
      resumes: true,
    },
  ])("offers to resume an interrupted run on $name", ({ nativeResume, delivered, resumes }) => {
    const providerThreadId = ProviderThreadId.make("stopped-thread");
    const sessionId = ProviderSessionId.make("stopped-session");
    const attemptId = RunAttemptId.make("stopped-attempt");
    const stopped = { ...run("stopped", 1, "interrupted"), providerThreadId };
    const projection = {
      ...v2Projection,
      runs: [stopped],
      attempts: [{ id: attemptId, runId: stopped.id, attemptOrdinal: 1, reason: "initial" }],
      providerTurns: delivered ? [{ runAttemptId: attemptId }] : [],
      providerThreads: [{ id: providerThreadId, providerSessionId: sessionId }],
      providerSessions: [
        { id: sessionId, capabilities: { turns: { supportsNativeResume: nativeResume } } },
      ],
    } as unknown as typeof v2Projection;
    expect(deriveResumableRunId(projection, null)).toBe(resumes ? stopped.id : null);
  });

  it("offers manual retry for a failed provider turn even without native resume", () => {
    const providerThreadId = ProviderThreadId.make("failed-acp-thread");
    const sessionId = ProviderSessionId.make("failed-acp-session");
    const attemptId = RunAttemptId.make("failed-acp-attempt");
    const failed = {
      ...run("failed-acp", 1, "failed"),
      providerThreadId,
      rootNodeId: NodeId.make("root"),
      completedAt: now,
    };
    const item = {
      id: TurnItemId.make("failed-acp-error"),
      threadId: v2Projection.thread.id,
      runId: failed.id,
      nodeId: failed.rootNodeId,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "error" as const,
      status: "failed" as const,
      title: "Provider error",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      failure: {
        class: "provider_error" as const,
        message: "User location is not supported for the API use.",
        code: "FAILED_PRECONDITION",
        retryable: false,
      },
    };
    const projection = {
      ...v2Projection,
      runs: [failed],
      attempts: [{ id: attemptId, runId: failed.id, attemptOrdinal: 1, reason: "initial" }],
      providerTurns: [{ runAttemptId: attemptId }],
      providerThreads: [{ id: providerThreadId, providerSessionId: sessionId }],
      providerSessions: [
        { id: sessionId, capabilities: { turns: { supportsNativeResume: false } } },
      ],
      turnItems: [item],
    } as unknown as typeof v2Projection;
    expect(deriveResumableRunId(projection, null)).toBe(failed.id);
  });

  it("keeps a subscription limit visible while later messages stay queued", () => {
    const failed = {
      ...run("limited", 1, "failed"),
      rootNodeId: NodeId.make("root"),
      completedAt: now,
    };
    const queued = run("queued", 2, "queued");
    const item = {
      id: TurnItemId.make("limit-error"),
      threadId: v2Projection.thread.id,
      runId: failed.id,
      nodeId: failed.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "error" as const,
      status: "failed" as const,
      title: "Usage limit reached",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      failure: {
        class: "usage_limit" as const,
        message: "Plan limit reached",
        code: "usageLimitExceeded",
        retryable: null,
      },
    };
    const projection = { ...v2Projection, runs: [failed, queued], turnItems: [item] };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(failed.id);
    expect(deriveThreadActivityRun(projection)?.runId).toBe(failed.id);
    expect(deriveThreadRuntime(projection)).toMatchObject({
      status: "failed",
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit",
    });
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(failed.id);
    const cancelledQueued = {
      ...run("cancelled-queued", 3, "cancelled"),
      startedAt: null,
      completedAt: now,
    };
    expect(
      usageLimitBlockedRun([failed, queued, cancelledQueued], projection.turnItems, null)?.id,
    ).toBe(failed.id);
    expect(
      deriveThreadRuntime({ ...projection, runs: [failed, queued, cancelledQueued] }),
    ).toMatchObject({ status: "failed", lastErrorClass: "usage_limit" });
    const providerError = {
      ...projection,
      turnItems: [{ ...item, failure: { ...item.failure, class: "provider_error" as const } }],
    };
    expect(deriveThreadRuntime(providerError)).toMatchObject({
      status: "queued",
      lastErrorClass: null,
    });
    expect(deriveResumableRunId(providerError, deriveThreadRuntime(providerError))).toBe(failed.id);
  });

  it("keeps live activity attached to an executing run when a newer run is queued", () => {
    const runningRun = run("run-running", 1, "running");
    const queuedRun = run("run-queued", 2, "queued");
    const projection = { ...v2Projection, runs: [queuedRun, runningRun], updatedAt: now };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(queuedRun.id);
    expect(deriveThreadActivityRun(projection)).toMatchObject({
      runId: runningRun.id,
      status: "running",
    });

    const runtime = deriveThreadRuntime(projection);
    expect(runtime).toMatchObject({
      status: "running",
      activeRunId: runningRun.id,
    });
    expect(threadRuntimeHasInterruptibleRun(runtime)).toBe(true);
  });

  it("marks an open run whose provider turn already ended", () => {
    const attemptId = RunAttemptId.make("attempt-open");
    const openRun = { ...run("run-open", 1, "running"), activeAttemptId: attemptId };
    const providerTurn = (status: "running" | "failed") => ({
      id: ProviderTurnId.make("provider-turn-open"),
      providerThreadId: ProviderThreadId.make("provider-thread-open"),
      nodeId: NodeId.make("node-open"),
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status,
      startedAt: now,
      completedAt: status === "running" ? null : now,
    });
    const projection = (status: "running" | "failed") => ({
      ...v2Projection,
      runs: [openRun],
      providerTurns: [providerTurn(status)],
      updatedAt: now,
    });

    expect(deriveThreadActivityRun(projection("running"))?.turnEnded).toBeUndefined();
    expect(deriveThreadActivityRun(projection("failed"))).toMatchObject({
      status: "running",
      turnEnded: true,
    });
  });

  it("presents a held queue as the stopped run instead of queued work", () => {
    const interrupted = { ...run("run-interrupted", 1, "interrupted"), completedAt: now };
    const held = { ...run("run-held", 2, "queued"), queueHeld: true };
    const projection = { ...v2Projection, runs: [interrupted, held], updatedAt: now };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(interrupted.id);
    expect(deriveThreadActivityRun(projection)?.runId).toBe(interrupted.id);
    expect(deriveThreadRuntime(projection)).toMatchObject({
      status: "interrupted",
      activeRunId: null,
    });
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(interrupted.id);

    const resumed = { ...projection, runs: [interrupted, { ...held, queueHeld: false }] };
    expect(deriveThreadRuntime(resumed)).toMatchObject({ status: "queued" });

    const onlyHeld = {
      ...projection,
      runs: [held],
      thread: { ...projection.thread, activeProviderThreadId: null },
    };
    expect(deriveLatestThreadRun(onlyHeld)).toBeNull();
    expect(deriveThreadRuntime(onlyHeld)).toBeNull();
  });

  it.each([
    { name: "no requests", requests: [], runId: "run-stopped", held: false, expected: true },
    {
      name: "a pending request",
      requests: [request("approval", "pending")],
      runId: "run-stopped",
      held: false,
      expected: false,
    },
    {
      name: "only a resolved request",
      requests: [request("approval", "resolved")],
      runId: "run-stopped",
      held: false,
      expected: true,
    },
    {
      name: "a held queue with no run to continue",
      requests: [request("approval", "pending")],
      runId: null,
      held: true,
      expected: true,
    },
  ])("decides whether Resume can start with $name", ({ requests, runId, held, expected }) => {
    expect(
      canResumeThread(
        { runtimeRequests: requests },
        runId === null ? null : RunId.make(runId),
        held,
      ),
    ).toBe(expected);
  });

  it("does not expose a queued-only run as interruptible", () => {
    const queuedRun = run("run-queued", 1, "queued");
    const projection = { ...v2Projection, runs: [queuedRun], updatedAt: now };

    expect(deriveThreadActivityRun(projection)).toMatchObject({
      runId: queuedRun.id,
      status: "queued",
    });

    const runtime = deriveThreadRuntime(projection);
    expect(runtime).toMatchObject({
      status: "queued",
      activeRunId: null,
    });
    expect(threadRuntimeHasInterruptibleRun(runtime)).toBe(false);
  });

  it("names a starting provider by its instance display name, falling back to the driver label", () => {
    const startingRun = run("run-starting", 1, "starting");
    const projection = { ...v2Projection, runs: [startingRun], updatedAt: now };
    const instanceId = startingRun.providerInstanceId;
    const driver = ProviderDriverKind.make("acpRegistry");

    expect(
      deriveThreadActivityRun(projection, [{ instanceId, driver, displayName: "OMP" }])
        ?.providerStartingLabel,
    ).toBe("Starting OMP");
    expect(
      deriveThreadActivityRun(projection, [{ instanceId, driver, displayName: undefined }])
        ?.providerStartingLabel,
    ).toBe("Starting ACP Registry");
  });
});

describe("presentRunStop", () => {
  const signal = (type: "run_interrupt_request" | "run_interrupt_result", runId: RunId) => ({
    id: TurnItemId.make(`${type}:${runId}`),
    threadId: v2Projection.thread.id,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: type === "run_interrupt_result" ? ("interrupted" as const) : ("completed" as const),
    title: "Interrupt",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type,
    message: "Stopped by user",
  });
  const running = run("run-stopping", 1, "running");
  const request = signal("run_interrupt_request", running.id);

  it.each([
    {
      name: "a Stop the agent is winding down",
      runs: [running],
      turnItems: [request],
      state: "stopping",
    },
    {
      name: "a Stop the provider never confirmed",
      runs: [running],
      turnItems: [{ ...request, unresponsiveAt: now }],
      state: "unresponsive",
    },
    {
      name: "a Stop that ended the run",
      runs: [running],
      turnItems: [request, signal("run_interrupt_result", running.id)],
      state: null,
    },
    {
      name: "a settled run's background work still stopping",
      runs: [{ ...running, status: "completed" as const, completedAt: now }],
      turnItems: [request],
      state: null,
    },
    {
      name: "a settled run whose background work ignored Stop",
      runs: [{ ...running, status: "completed" as const, completedAt: now }],
      turnItems: [{ ...request, unresponsiveAt: now }],
      state: "unresponsive",
    },
  ])("presents $name", ({ runs, turnItems, state }) => {
    expect(presentRunStop({ runs, turnItems })?.state ?? null).toBe(state);
  });
});

describe("deriveRunlessWorkStartedAt", () => {
  const later = DateTime.makeUnsafe("2026-07-28T10:05:00.000Z");
  const rootTurn = (
    status: OrchestrationV2ExecutionNode["status"],
    startedAt = now,
  ): OrchestrationV2ExecutionNode => ({
    id: NodeId.make("child-root"),
    threadId: v2Projection.thread.id,
    runId: null,
    parentNodeId: null,
    rootNodeId: NodeId.make("child-root"),
    kind: "root_turn",
    status,
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt,
    completedAt: null,
  });

  const nativeChild = {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      creationSource: "provider" as const,
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent" as const,
        rootThreadId: ThreadId.make("parent"),
      },
    },
  };

  it("times a provider-native subagent from its runless root turn while it works", () => {
    const providerThreadId = ProviderThreadId.make("native-child");
    const providerTurnId = ProviderTurnId.make("native-child-turn");
    const node = { ...rootTurn("running", later), providerThreadId, providerTurnId };
    const providerTurn = {
      id: providerTurnId,
      providerThreadId,
      nodeId: node.id,
      runAttemptId: null,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: later,
      completedAt: null,
      tokenUsage: {
        usedTokens: 1_000,
        turnOutputTokens: 125,
        turnGenerationOutputTokens: 120,
        turnGenerationDurationMs: 1_000,
        updatedAt: "2026-07-28T10:05:02.500Z",
      },
      upstreamQuietSince: DateTime.makeUnsafe("2026-07-28T10:05:01.000Z"),
    };
    const projection = {
      ...nativeChild,
      thread: {
        ...nativeChild.thread,
        activeProviderThreadId: providerThreadId,
      },
      nodes: [node],
      providerTurns: [providerTurn],
    };
    expect(deriveRunlessWorkStartedAt(projection)).toBe("2026-07-28T10:05:00.000Z");
    const subagentStatus = deriveProviderSubagentStatus(projection);
    expect(subagentStatus?.runningOutputTokensPerSecond).toBe(50);
    expect(subagentStatus?.runningGenerationTokensPerSecond).toBe(120);
    expect(subagentStatus?.upstreamQuietSince).toBe("2026-07-28T10:05:01.000Z");
    const nextNodeId = NodeId.make("child-next-root");
    expect(
      deriveProviderSubagentStatus({
        ...projection,
        nodes: [
          node,
          {
            ...node,
            id: nextNodeId,
            rootNodeId: nextNodeId,
            providerTurnId: ProviderTurnId.make("next"),
          },
        ],
      })?.runningOutputTokensPerSecond,
    ).toBeUndefined();
    expect(deriveThreadRuntime(projection)).toBeNull();
  });

  it("ignores root turns that belong to a run, and threads the provider does not run", () => {
    const owned = { ...rootTurn("running"), runId: RunId.make("run-1") };
    expect(deriveRunlessWorkStartedAt({ ...nativeChild, nodes: [owned] })).toBeNull();
    expect(
      deriveRunlessWorkStartedAt({ ...v2Projection, nodes: [rootTurn("running")] }),
    ).toBeNull();
  });
});

describe("deriveProviderSubagentStatus", () => {
  const root = {
    id: NodeId.make("child-root"),
    threadId: v2Projection.thread.id,
    runId: null,
    parentNodeId: null,
    rootNodeId: NodeId.make("child-root"),
    kind: "root_turn" as const,
    status: "completed" as const,
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: now,
  };
  const child = (creationSource: "provider" | "mcp") => ({
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      creationSource,
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent" as const,
        rootThreadId: ThreadId.make("parent"),
      },
    },
    nodes: [root],
  });

  it("leaves T3 delegated tasks and ordinary threads alone", () => {
    expect(deriveProviderSubagentStatus(child("mcp"))).toBeNull();
    expect(deriveProviderSubagentStatus({ ...v2Projection, nodes: [root] })).toBeNull();
  });
});

describe("provider-reported model selection", () => {
  const selected = v2Projection.thread.modelSelection;
  const reported = { ...selected, options: [{ id: "reasoningEffort", value: "default" }] };
  const providerThread = {
    id: ProviderThreadId.make("active"),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: selected.instanceId,
    providerSessionId: ProviderSessionId.make("session"),
    appThreadId: v2Projection.thread.id,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle" as const,
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    nativeMetadata: { modelSelection: reported },
  };
  const projection = {
    ...v2Projection,
    thread: { ...v2Projection.thread, activeProviderThreadId: providerThread.id },
    providerThreads: [providerThread],
  };

  it("reads only the active provider thread's reported selection", () => {
    expect(deriveReportedModelSelection(projection)).toBe(reported);
    expect(
      deriveReportedModelSelection({
        ...projection,
        thread: { ...projection.thread, activeProviderThreadId: null },
      }),
    ).toBeNull();
    expect(
      deriveReportedModelSelection({
        ...projection,
        providerThreads: [
          { ...providerThread, providerInstanceId: ProviderInstanceId.make("other") },
        ],
      }),
    ).toBeNull();
  });
});

describe("formatModelSelectionEffort", () => {
  it("labels an old Ultracode effort by the effort it runs at", () => {
    const models = [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "effort",
              label: "Reasoning",
              type: "select",
              options: [
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "Extra High" },
              ],
            },
            { id: "ultracode", label: "Ultracode", type: "boolean" },
          ],
        }),
      },
    ];
    const selection = createModelSelection(
      ProviderInstanceId.make("claudeAgent"),
      "claude-opus-5-5",
      [{ id: "effort", value: "ultracode" }],
    );

    expect(formatModelSelectionEffort(selection, models)).toBe("Extra High");
  });

  it("reads ACP thought_level and role: reasoning controls for cataloged and uncataloged models", () => {
    const models = [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "thought_level",
              label: "Thinking",
              type: "select",
              role: "reasoning",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        }),
      },
      {
        slug: "acp-custom-agent",
        name: "ACP Custom Agent",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "custom_thinking_mode",
              label: "Thinking",
              type: "select",
              role: "reasoning",
              options: [{ id: "deep", label: "Deep" }],
            },
          ],
        }),
      },
    ];
    const antigravitySelection = createModelSelection(
      ProviderInstanceId.make("antigravity"),
      "gemini-4-neon",
      [{ id: "thought_level", value: "high" }],
    );
    const customSelection = createModelSelection(
      ProviderInstanceId.make("acpRegistry"),
      "acp-custom-agent",
      [{ id: "custom_thinking_mode", value: "deep" }],
    );
    const uncatalogedSelection = createModelSelection(
      ProviderInstanceId.make("antigravity"),
      "gemini-4-neon-preview",
      [{ id: "thought_level", value: "high" }],
    );

    expect(formatModelSelectionEffort(antigravitySelection, models)).toBe("High");
    expect(formatModelSelectionEffort(customSelection, models)).toBe("Deep");
    expect(
      formatSubagentEffort({
        modelSlug: "gemini-4-neon-preview",
        modelSelection: uncatalogedSelection,
        provider: { driver: ProviderDriverKind.make("antigravity"), models },
      }),
    ).toBe("high");
    expect(
      readSelectedEffortValue(customSelection, models[1]?.capabilities?.optionDescriptors),
    ).toBe("deep");
  });
});

describe("isBackgroundWorkStopPending", () => {
  const sent = { threadKey: "env:thread", taskIds: ["dev-server"], retryAt: null };
  const accepted = { ...sent, retryAt: 10_000 };

  it("ends once the stopped tasks leave, even if new work starts", () => {
    expect(isBackgroundWorkStopPending(accepted, "env:thread", [], false)).toBe(false);
    expect(isBackgroundWorkStopPending(accepted, "env:thread", [{ taskId: "next" }], false)).toBe(
      false,
    );
  });
});

describe("compactBackgroundWorkLabels", () => {
  const watch = (number: string, repository = "github.com/acme/app") => ({
    taskId: `pull-request-watch:${repository}#${number}`,
    kind: "monitor" as const,
    label: `Watching pull request #${number}`,
  });
  const labels = (items: ReadonlyArray<ReturnType<typeof watch>>, resolve = mSource) =>
    compactBackgroundWorkLabels(items, resolve).map((item) => item.label);
  // Mirrors the translator's catalog entries for the compacted label messages.
  const zhCatalog: Readonly<Record<string, unknown>> = {
    "5970c4e2fa669746": [["first"], "、", ["rest"]],
    "9cbfb8fc9be6b579": ["正在监视合并请求 ", ["references"]],
    e9f7bbee69f6ff6b: [["items"], " 和 ", ["last"]],
  };
  const zhMessages = createMessages({
    getLocale: () => "zh",
    lookupTranslation: (_tree, options) => zhCatalog[options.$_hash],
  });

  it("joins pr watch labels with source text in English", () => {
    expect(labels([watch("12"), watch("34")], mSource)).toEqual([
      "Watching pull requests #12 and #34",
    ]);
    expect(labels([watch("12"), watch("34"), watch("56")], mSource)).toEqual([
      "Watching pull requests #12, #34 and #56",
    ]);
    expect(
      labels(
        ["12", "34", "56", "78", "90", "101"].map((number) => watch(number)),
        mSource,
      ),
    ).toEqual(["Watching pull requests #12, #34, #56, #78, #90 and #101"]);
    expect(
      labels([watch("12", "github.com/acme/app"), watch("12", "github.com/acme/other")], mSource),
    ).toEqual(["Watching pull requests github.com/acme/app#12 and github.com/acme/other#12"]);
  });

  it("joins pr watch labels through a Chinese GT catalog lookup", () => {
    const two = labels([watch("12"), watch("34")], zhMessages);
    const three = labels([watch("12"), watch("34"), watch("56")], zhMessages);
    const six = labels(
      ["12", "34", "56", "78", "90", "101"].map((number) => watch(number)),
      zhMessages,
    );
    const sameNumber = labels(
      [watch("12", "github.com/acme/app"), watch("12", "github.com/acme/other")],
      zhMessages,
    );
    expect(two).toEqual(["正在监视合并请求 #12 和 #34"]);
    expect(three).toEqual(["正在监视合并请求 #12、#34 和 #56"]);
    expect(six).toEqual(["正在监视合并请求 #12、#34、#56、#78、#90 和 #101"]);
    expect(sameNumber).toEqual([
      "正在监视合并请求 github.com/acme/app#12 和 github.com/acme/other#12",
    ]);
    for (const text of [...two, ...three, ...six, ...sameNumber]) {
      expectNoRawPlaceholders(text);
    }
  });
});

describe("presentPendingBackgroundWork", () => {
  const monitor = (id: string, awaited = true): OrchestrationV2PendingBackgroundTask => ({
    taskId: id,
    kind: "monitor",
    ...(awaited ? { awaited: true as const } : {}),
  });
  const command = (id: string): OrchestrationV2PendingBackgroundTask => ({
    taskId: id,
    kind: "command",
  });
  const backgroundTask = (id: string): OrchestrationV2PendingBackgroundTask => ({
    taskId: id,
    kind: "background_task",
  });

  it("names waiting monitors and running commands in English and Chinese", () => {
    const monitors = Array.from({ length: 6 }, (_, index) => monitor(`monitor-${index}`));
    const commands = [command("command-1"), command("command-2")];

    const waitingEn = presentPendingBackgroundWork(monitors);
    const waitingZh = presentPendingBackgroundWork(monitors, translateUi.bind(null, "zh-CN"));
    const runningEn = presentPendingBackgroundWork(commands);
    const runningZh = presentPendingBackgroundWork(commands, translateUi.bind(null, "zh-CN"));

    expect(waitingEn?.title).toBe("Waiting on 6 monitors");
    expect(waitingEn?.waiting).toBe(true);
    expect(waitingZh?.title).toBe("正在等待 6 个监视任务");
    expect(waitingZh?.waiting).toBe(true);
    expect(runningEn?.title).toBe("Running 2 commands");
    expect(runningEn?.waiting).toBe(false);
    expect(runningZh?.title).toBe("正在运行 2 个命令");
    expect(runningZh?.waiting).toBe(false);
    for (const text of [
      waitingEn?.title ?? "",
      waitingZh?.title ?? "",
      runningEn?.title ?? "",
      runningZh?.title ?? "",
    ])
      expectNoRawPlaceholders(text);
  });

  it("joins mixed kinds in English and Chinese", () => {
    const tasks = [
      command("command-1"),
      command("command-2"),
      monitor("monitor-1"),
      backgroundTask("background-1"),
    ];

    const english = presentPendingBackgroundWork(tasks);
    const chinese = presentPendingBackgroundWork(tasks, translateUi.bind(null, "zh-CN"));

    expect(english?.title).toBe("Waiting on 2 commands, 1 monitor and 1 background task");
    expect(chinese?.title).toBe("正在等待 2 个命令、1 个监视任务 和 1 个后台任务");
    expect(english?.waiting).toBe(true);
    expect(chinese?.waiting).toBe(true);
    expectNoRawPlaceholders(english?.title ?? "");
    expectNoRawPlaceholders(chinese?.title ?? "");
  });
});

describe("splitPendingBackgroundWork", () => {
  const tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask> = [
    { taskId: "signin", kind: "command", description: "Approve sign-in", needsUserAction: true },
    { taskId: "unlock", kind: "command", description: "Unlock phone", needsUserAction: true },
    { taskId: "test", kind: "command" },
    { taskId: "lint", kind: "command" },
  ];

  it("joins user action and background work in English and Chinese", () => {
    const english = splitPendingBackgroundWork(tasks);
    const chinese = splitPendingBackgroundWork(tasks, translateUi.bind(null, "zh-CN"));

    expect(english.userAction?.title).toBe("Waiting on you · Approve sign-in and Unlock phone");
    expect(english.background?.title).toBe("Running 2 commands");
    expect(chinese.userAction?.title).toBe("等待你的操作 · Approve sign-in 和 Unlock phone");
    expect(chinese.background?.title).toBe("正在运行 2 个命令");
    for (const text of [
      english.userAction?.title ?? "",
      english.background?.title ?? "",
      chinese.userAction?.title ?? "",
      chinese.background?.title ?? "",
      ...(english.userAction?.items.map((item) => item.label) ?? []),
      ...(chinese.userAction?.items.map((item) => item.label) ?? []),
    ])
      expectNoRawPlaceholders(text);
  });
});
