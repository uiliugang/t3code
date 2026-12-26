import { ProviderInstanceId, RunId } from "@t3tools/contracts";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import {
  findNextAttentionSurfaceId,
  resolvePullRequestTabStatus,
  resolveSubagentsTabStatus,
  resolveTerminalTabStatus,
  resolveThreadTabStatus,
  type ThreadTabStatusInput,
} from "./rightPanelTabStatus";

function runtime(status: NonNullable<ThreadTabStatusInput["runtime"]>["status"]) {
  return {
    status,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function latestRun(status: NonNullable<ThreadTabStatusInput["latestRun"]>["status"]) {
  return {
    runId: RunId.make("run-1"),
    status,
    requestedAt: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    assistantMessageId: null,
  };
}

describe("resolveThreadTabStatus", () => {
  it("prioritizes approval over user input, failure, and running", () => {
    const status = resolveThreadTabStatus({
      hasPendingApprovals: true,
      hasPendingUserInput: true,
      runtime: runtime("failed"),
      latestRun: latestRun("failed"),
    });
    expect(status?.kind).toBe("approval");
    expect(status?.attention).toBe(true);
    expect(status ? mSource(status.label) : null).toBe("needs approval");

    const subagentApproval = resolveThreadTabStatus({
      pendingSubagentRequest: "approval",
      runtime: runtime("running"),
    });
    expect(subagentApproval?.kind).toBe("approval");
    expect(subagentApproval?.attention).toBe(true);
  });

  it("reports user input from the thread or a child subagent", () => {
    const direct = resolveThreadTabStatus({
      hasPendingUserInput: true,
      runtime: runtime("failed"),
    });
    expect(direct?.kind).toBe("user_input");
    expect(direct?.attention).toBe(true);
    expect(direct ? mSource(direct.label) : null).toBe("needs input");

    const subagent = resolveThreadTabStatus({
      pendingSubagentRequest: "user_input",
      runtime: runtime("running"),
    });
    expect(subagent?.kind).toBe("user_input");
  });

  it("reports error when the thread failed and is not actively running a new turn", () => {
    const failedRuntime = resolveThreadTabStatus({
      runtime: runtime("failed"),
    });
    expect(failedRuntime?.kind).toBe("error");
    expect(failedRuntime?.attention).toBe(true);
    expect(failedRuntime ? mSource(failedRuntime.label) : null).toBe("failed");

    const failedLatestRunIdle = resolveThreadTabStatus({
      runtime: runtime("idle"),
      latestRun: latestRun("failed"),
    });
    expect(failedLatestRunIdle?.kind).toBe("error");
    expect(failedLatestRunIdle?.attention).toBe(true);

    const retriedRunning = resolveThreadTabStatus({
      runtime: runtime("running"),
      latestRun: latestRun("failed"),
    });
    expect(retriedRunning?.kind).toBe("running");
    expect(retriedRunning?.attention).toBe(false);
    expect(retriedRunning ? mSource(retriedRunning.label) : null).toBe("running");

    expect(
      resolveThreadTabStatus({
        runtime: runtime("completed"),
        latestRun: latestRun("completed"),
      }),
    ).toBeNull();
    expect(resolveThreadTabStatus(null)).toBeNull();
  });
});

describe("resolveSubagentsTabStatus", () => {
  it("maps approval, user_input, error, running, and null", () => {
    expect(resolveSubagentsTabStatus("approval")).toMatchObject({
      kind: "approval",
      attention: true,
    });
    expect(resolveSubagentsTabStatus("user_input")).toMatchObject({
      kind: "user_input",
      attention: true,
    });
    const failed = resolveSubagentsTabStatus("error");
    expect(failed).toMatchObject({ kind: "error", attention: true });
    expect(failed ? mSource(failed.label) : null).toBe("failed");

    const running = resolveSubagentsTabStatus("running");
    expect(running).toMatchObject({ kind: "running", attention: false });
    expect(running ? mSource(running.label) : null).toBe("running");

    expect(resolveSubagentsTabStatus(null)).toBeNull();
  });
});

describe("resolvePullRequestTabStatus", () => {
  it("reports checks failing, changes requested, and pending checks only on open pull requests", () => {
    const failing = resolvePullRequestTabStatus({
      state: "open",
      checksState: "failing",
      reviewDecision: "changes-requested",
    });
    expect(failing).toMatchObject({ kind: "error", attention: true });
    expect(failing ? mSource(failing.label) : null).toBe("checks failing");

    const changesRequested = resolvePullRequestTabStatus({
      state: "open",
      checksState: "pending",
      reviewDecision: "changes-requested",
    });
    expect(changesRequested).toMatchObject({ kind: "error", attention: true });
    expect(changesRequested ? mSource(changesRequested.label) : null).toBe("changes requested");

    const pending = resolvePullRequestTabStatus({
      state: "open",
      checksState: "pending",
      reviewDecision: "approved",
    });
    expect(pending).toMatchObject({ kind: "running", attention: false });
    expect(pending ? mSource(pending.label) : null).toBe("checks running");

    expect(
      resolvePullRequestTabStatus({
        state: "open",
        checksState: "passing",
        reviewDecision: "approved",
      }),
    ).toBeNull();
    expect(
      resolvePullRequestTabStatus({
        state: "merged",
        checksState: "failing",
        reviewDecision: "changes-requested",
      }),
    ).toBeNull();
    expect(
      resolvePullRequestTabStatus({
        state: "closed",
        checksState: "pending",
      }),
    ).toBeNull();
  });
});

describe("resolveTerminalTabStatus", () => {
  it("prefers failed terminal sessions over running subprocesses across split panes", () => {
    const failedExit = resolveTerminalTabStatus({ terminalIds: ["term-1", "term-2"] }, [
      {
        terminalId: "term-1",
        status: "running",
        exitCode: null,
        hasRunningSubprocess: true,
      },
      {
        terminalId: "term-2",
        status: "exited",
        exitCode: 1,
        hasRunningSubprocess: false,
      },
    ]);
    expect(failedExit).toMatchObject({ kind: "error", attention: true });
    expect(failedExit ? mSource(failedExit.label) : null).toBe("command failed");

    const errorStatus = resolveTerminalTabStatus(
      { terminalIds: ["term-1"] },
      new Map([
        [
          "term-1",
          {
            status: "error",
            exitCode: null,
            hasRunningSubprocess: false,
          },
        ],
      ]),
    );
    expect(errorStatus).toMatchObject({ kind: "error", attention: true });

    const running = resolveTerminalTabStatus({ terminalIds: ["term-1", "term-2"] }, [
      {
        terminalId: "term-1",
        status: "exited",
        exitCode: 0,
        hasRunningSubprocess: false,
      },
      {
        terminalId: "term-2",
        status: "running",
        exitCode: null,
        hasRunningSubprocess: true,
      },
    ]);
    expect(running).toMatchObject({ kind: "running", attention: false });
    expect(running ? mSource(running.label) : null).toBe("running");

    expect(
      resolveTerminalTabStatus({ terminalIds: ["term-1"] }, [
        {
          terminalId: "term-1",
          status: "exited",
          exitCode: 0,
          hasRunningSubprocess: false,
        },
      ]),
    ).toBeNull();
  });
});

describe("findNextAttentionSurfaceId", () => {
  const surfaces = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }] as const;

  it("cycles forward from the active tab and wraps around", () => {
    const attention = new Set(["a", "c"]);
    expect(findNextAttentionSurfaceId(surfaces, "a", attention)).toBe("c");
    expect(findNextAttentionSurfaceId(surfaces, "b", attention)).toBe("c");
    expect(findNextAttentionSurfaceId(surfaces, "c", attention)).toBe("a");
    expect(findNextAttentionSurfaceId(surfaces, "d", attention)).toBe("a");
  });

  it("returns null when the active tab is the only attention tab or none exist", () => {
    expect(findNextAttentionSurfaceId(surfaces, "b", new Set(["b"]))).toBeNull();
    expect(findNextAttentionSurfaceId(surfaces, "b", new Set())).toBeNull();
    expect(findNextAttentionSurfaceId(surfaces, "b", new Set(["missing"]))).toBeNull();
  });

  it("returns the first attention surface when no active surface matches", () => {
    expect(findNextAttentionSurfaceId(surfaces, null, new Set(["c", "d"]))).toBe("c");
    expect(findNextAttentionSurfaceId(surfaces, "unknown", new Set(["b", "d"]))).toBe("b");
  });
});
