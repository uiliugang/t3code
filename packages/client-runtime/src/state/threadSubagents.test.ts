import { describe, expect, it } from "vite-plus/test";
import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  deriveThreadAgentTabs,
  deriveThreadTurnSubagents,
  resolveSubagentPillSegment,
  resolveSubagentStopTarget,
} from "./threadSubagents.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);

function subagent(
  overrides: Omit<Partial<OrchestrationV2Subagent>, "id"> & { readonly id: string },
): OrchestrationV2Subagent {
  const { id, ...rest } = overrides;
  return {
    id: NodeId.make(id),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    parentNodeId: NodeId.make("node-1"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: ThreadId.make(`thread-${id}`),
    nativeTaskRef: null,
    prompt: "Do the thing",
    title: "Worker",
    model: "gpt-5.4",
    status: "running",
    result: null,
    startedAt: at("2026-06-20T00:00:00.000Z"),
    completedAt: null,
    updatedAt: at("2026-06-20T00:00:01.000Z"),
    ...rest,
  };
}

const run = (
  id: string,
  status: "queued" | "running" | "completed" | "cancelled" | "rolled_back",
  overrides: { readonly ordinal?: number; readonly started?: boolean } = {},
) =>
  ({
    id: RunId.make(id),
    status,
    ordinal: overrides.ordinal ?? Number(id.slice("run-".length)),
    startedAt: overrides.started === false ? null : at("2026-06-20T00:00:00.000Z"),
  }) as never;
const activeRun = run("run-1", "running");
const finishedRun = run("run-1", "completed");

describe("deriveThreadTurnSubagents", () => {
  it.each(["running"] as const)("keeps finished workflows after a later %s turn", (status) => {
    const workflow = subagent({
      id: "workflow",
      status: "completed",
      workflow: { phases: [], agents: [] },
    });
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", status)],
      subagents: [
        workflow,
        subagent({ id: "old", status: "completed" }),
        subagent({
          id: "recent",
          runId: RunId.make("run-2"),
          status,
          updatedAt: at("2026-06-20T00:00:09.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["recent", "workflow"]);
    expect(resolveSubagentPillSegment(turn)).not.toBeNull();
  });

  it("scopes the roster to the active run and orders it by start time", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [run("run-0", "completed"), activeRun],
      subagents: [
        subagent({ id: "b", startedAt: at("2026-06-20T00:00:05.000Z") }),
        subagent({ id: "old", runId: RunId.make("run-0"), status: "completed" }),
        subagent({ id: "a", startedAt: at("2026-06-20T00:00:02.000Z") }),
      ],
    });

    expect(turn?.runId).toBe("run-1");
    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(turn?.turnActive).toBe(true);
  });

  it("lists every live agent from earlier turns once no turn is running", () => {
    const turn = deriveThreadTurnSubagents({
      runs: ["run-103", "run-105", "run-107", "run-109"].map((id) => run(id, "completed")),
      subagents: [
        subagent({
          id: "settled-103",
          runId: RunId.make("run-103"),
          status: "completed",
          startedAt: at("2026-06-20T00:00:00.000Z"),
          updatedAt: at("2026-06-20T00:00:04.000Z"),
        }),
        subagent({
          id: "bg-103",
          runId: RunId.make("run-103"),
          startedAt: at("2026-06-20T00:00:01.000Z"),
          updatedAt: at("2026-06-20T00:00:05.000Z"),
        }),
        subagent({
          id: "bg-105",
          runId: RunId.make("run-105"),
          startedAt: at("2026-06-20T00:00:02.000Z"),
          updatedAt: at("2026-06-20T00:00:06.000Z"),
        }),
        subagent({
          id: "bg-107",
          runId: RunId.make("run-107"),
          startedAt: at("2026-06-20T00:00:03.000Z"),
          updatedAt: at("2026-06-20T00:00:07.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["bg-103", "bg-105", "bg-107"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("3/3");
  });

  it("keeps the active turn's roster and adds a live agent from an earlier turn", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [run("run-0", "completed"), activeRun],
      subagents: [
        subagent({ id: "background", runId: RunId.make("run-0") }),
        subagent({ id: "earlier-done", runId: RunId.make("run-0"), status: "completed" }),
        subagent({ id: "working", startedAt: at("2026-06-20T00:00:05.000Z") }),
        subagent({
          id: "done",
          status: "completed",
          startedAt: at("2026-06-20T00:00:06.000Z"),
        }),
      ],
    });

    expect(turn?.runId).toBe("run-1");
    expect(turn?.turnActive).toBe(true);
    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["background", "working", "done"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("2/3");
  });

  it("lists a workflow coordinator's members, which carry no run", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [],
      subagents: [
        subagent({ id: "member-0", runId: null, startedAt: at("2026-06-20T00:00:01.000Z") }),
        subagent({
          id: "member-1",
          runId: null,
          status: "completed",
          startedAt: at("2026-06-20T00:00:02.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["member-0", "member-1"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("1/2");
  });

  it("keeps the finished agents reachable while their turn is the latest", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun],
      subagents: [
        subagent({ id: "a", status: "completed" }),
        subagent({ id: "b", status: "failed" }),
      ],
    });

    expect(resolveSubagentPillSegment(turn)?.label).toBe("2 done");
  });

  it("drops finished agents from the pill once a later turn ran without any", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", "completed")],
      subagents: [subagent({ id: "a", status: "completed" })],
    });

    expect(resolveSubagentPillSegment(turn)).toBeNull();
  });

  it("keeps the latest turn's agents when an earlier turn's background agent finishes later", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", "completed")],
      subagents: [
        subagent({ id: "late", status: "completed", updatedAt: at("2026-06-20T00:00:09.000Z") }),
        subagent({
          id: "latest",
          runId: RunId.make("run-2"),
          status: "completed",
          updatedAt: at("2026-06-20T00:00:05.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["latest"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("1 done");
  });
});

const stopAgent = {
  id: NodeId.make("agent"),
  threadId: ThreadId.make("parent"),
  childThreadId: ThreadId.make("child"),
  status: "running" as const,
  origin: "app_owned" as const,
  driver: ProviderDriverKind.make("codex"),
  runId: RunId.make("run"),
  nativeTaskRef: null,
};

describe("resolveSubagentStopTarget", () => {
  it.each(["pending", "running", "waiting"] as const)(
    "stops the parent task and child of an app-owned %s agent",
    (status) => {
      expect(resolveSubagentStopTarget({ ...stopAgent, status })).toEqual({
        kind: "subagent",
        input: { threadId: stopAgent.threadId, subagentId: stopAgent.id },
      });
      expect(resolveSubagentStopTarget({ ...stopAgent, status, childThreadId: null })).toBeNull();
    },
  );

  it.each(["idle", "completed", "failed", "cancelled", "interrupted"] as const)(
    "offers no Stop for a %s agent",
    (status) => {
      expect(resolveSubagentStopTarget({ ...stopAgent, status })).toBeNull();
    },
  );

  const native = {
    ...stopAgent,
    origin: "provider_native" as const,
    driver: ProviderDriverKind.make("claudeAgent"),
    childThreadId: null,
    nativeTaskRef: {
      driver: ProviderDriverKind.make("claudeAgent"),
      strength: "strong" as const,
      nativeId: "native-task",
    },
  };

  it("targets a supported native task without interrupting its parent run", () => {
    expect(resolveSubagentStopTarget(native)).toEqual({
      kind: "subagent",
      input: { threadId: native.threadId, subagentId: native.id },
    });
  });

  it("hides native Stop when the task cannot be identified or stopped", () => {
    expect(resolveSubagentStopTarget({ ...native, nativeTaskRef: null })).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        nativeTaskRef: { ...native.nativeTaskRef, strength: "weak" },
      }),
    ).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        nativeTaskRef: { ...native.nativeTaskRef, nativeId: null },
      }),
    ).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, runId: null })).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, status: "completed" })).toBeNull();
    expect(
      resolveSubagentStopTarget({ ...native, driver: ProviderDriverKind.make("codex") }),
    ).toBeNull();
  });

  it("stops the whole workflow through its own command", () => {
    const workflow = { name: "Review", phases: [], agents: [] };
    expect(resolveSubagentStopTarget({ ...native, workflow })).toEqual({
      kind: "workflow",
      input: { threadId: native.threadId, subagentId: native.id },
    });
    expect(resolveSubagentStopTarget({ ...native, workflow, status: "waiting" })).toBeNull();
    expect(resolveSubagentStopTarget({ ...stopAgent, workflow })).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, workflow, nativeTaskRef: null })).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        workflow,
        nativeTaskRef: { ...native.nativeTaskRef, nativeId: "" },
      }),
    ).toBeNull();
  });
});

describe("deriveThreadAgentTabs", () => {
  const settled = subagent({ id: "finished", createdBy: "user", status: "completed" });
  const queued = subagent({ id: "queued", createdBy: "user", status: "pending", startedAt: null });
  const failed = subagent({ id: "failed", createdBy: "user", status: "failed" });

  it("only puts user-created app-owned delegations in tabs", () => {
    const automatic = [
      subagent({ id: "native", origin: "provider_native" }),
      subagent({ id: "delegated" }),
      subagent({ id: "workflow", workflow: { phases: [], agents: [] } }),
    ];
    expect(deriveThreadAgentTabs({ runs: [activeRun], subagents: automatic })).toBeNull();
    const tabs = deriveThreadAgentTabs({
      runs: [activeRun],
      subagents: [...automatic, settled, queued, failed],
    });
    expect(tabs?.subagents.map(({ id }) => id)).toEqual(["failed", "finished", "queued"]);
    expect(tabs?.liveCount).toBe(1);
    expect(tabs?.settledCount).toBe(2);
  });

  it("keeps terminal agents until another turn starts, even when a follow-up is queued", () => {
    const next = run("run-2", "queued", { started: false });
    expect(
      deriveThreadAgentTabs({
        runs: [finishedRun, next],
        subagents: [settled, failed, queued],
      })?.subagents.map(({ id }) => id),
    ).toEqual(expect.arrayContaining(["finished", "failed", "queued"]));

    expect(
      deriveThreadAgentTabs({
        runs: [finishedRun, run("run-2", "completed")],
        subagents: [settled, failed, queued],
      })?.subagents.map(({ id }) => id),
    ).toEqual(["queued"]);
  });

  it("hides the workspace after a later turn with no remaining agents", () => {
    expect(
      deriveThreadAgentTabs({
        runs: [finishedRun, run("run-2", "completed")],
        subagents: [settled, failed],
      }),
    ).toBeNull();
  });

  it("deduplicates follow-up records for the same childThreadId and keeps the latest status in original slot order", () => {
    const sharedChild = ThreadId.make("thread-shared-child");
    const otherChild = ThreadId.make("thread-other-child");
    const tabs = deriveThreadAgentTabs({
      runs: [finishedRun],
      subagents: [
        subagent({
          id: "first-run",
          createdBy: "user",
          childThreadId: sharedChild,
          title: "Review auth",
          status: "completed",
          startedAt: at("2026-06-20T00:00:01.000Z"),
          updatedAt: at("2026-06-20T00:00:02.000Z"),
        }),
        subagent({
          id: "other-agent",
          createdBy: "user",
          childThreadId: otherChild,
          title: "Check tests",
          status: "completed",
          startedAt: at("2026-06-20T00:00:03.000Z"),
          updatedAt: at("2026-06-20T00:00:04.000Z"),
        }),
        subagent({
          id: "followup-run",
          createdBy: "user",
          childThreadId: sharedChild,
          title: "Review auth",
          status: "running",
          startedAt: at("2026-06-20T00:00:05.000Z"),
          updatedAt: at("2026-06-20T00:00:05.000Z"),
        }),
      ],
    });

    expect(tabs?.subagents.map((entry) => ({ id: entry.id, status: entry.status }))).toEqual([
      { id: "followup-run", status: "running" },
      { id: "other-agent", status: "completed" },
    ]);
    expect(tabs?.liveCount).toBe(1);
    expect(tabs?.settledCount).toBe(1);
  });

  it("deduplicates follow-up records for the same remote child thread", () => {
    const remoteChild = {
      environmentId: "remote-env" as never,
      label: "Remote",
      threadId: ThreadId.make("remote-thread-1"),
    };
    const tabs = deriveThreadAgentTabs({
      runs: [activeRun],
      subagents: [
        subagent({
          id: "remote-initial",
          createdBy: "user",
          childThreadId: null,
          remoteChild,
          status: "completed",
          startedAt: at("2026-06-20T00:00:01.000Z"),
          updatedAt: at("2026-06-20T00:00:02.000Z"),
        }),
        subagent({
          id: "remote-followup",
          createdBy: "user",
          childThreadId: null,
          remoteChild,
          status: "running",
          startedAt: at("2026-06-20T00:00:03.000Z"),
          updatedAt: at("2026-06-20T00:00:03.000Z"),
        }),
      ],
    });

    expect(tabs?.subagents.map((entry) => ({ id: entry.id, status: entry.status }))).toEqual([
      { id: "remote-followup", status: "running" },
    ]);
    expect(tabs?.liveCount).toBe(1);
    expect(tabs?.settledCount).toBe(0);
  });
});
