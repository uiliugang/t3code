import * as DateTime from "effect/DateTime";
import type { OrchestrationV2Subagent, OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";
import { translateUi, type UiTranslator } from "@t3tools/shared/uiLocale";

import { isActiveSubagentStatus, isTerminalSubagentStatus } from "./subagentRuntime.ts";
import { resolveActiveThreadRun } from "./threadWorkflows.ts";

type Projection = OrchestrationV2ThreadProjection;
type Subagent = OrchestrationV2Subagent;
type RunId = Projection["runs"][number]["id"];

export interface ThreadTurnSubagents {
  readonly runId: RunId | null;
  readonly turnActive: boolean;
  /** No later turn has run since these agents' turn. */
  readonly latestTurn: boolean;
  readonly subagents: ReadonlyArray<Subagent>;
  readonly liveCount: number;
  readonly settledCount: number;
}

export interface SubagentPillSegment {
  readonly label: string;
  readonly accessibilityLabel: string;
}

function orderKey(subagent: Subagent): number {
  return DateTime.toEpochMillis(subagent.startedAt ?? subagent.updatedAt);
}

export function deriveThreadTurnSubagents(
  projection: Pick<Projection, "runs" | "subagents">,
): ThreadTurnSubagents | null {
  const rolledBackRunIds = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const eligible = projection.subagents.filter(
    (subagent) => subagent.runId === null || !rolledBackRunIds.has(subagent.runId),
  );
  const [first] = eligible;
  if (first === undefined) return null;
  const activeRun = resolveActiveThreadRun(projection);
  const latestUpdated = eligible.reduce(
    (latest, subagent) =>
      DateTime.toEpochMillis(subagent.updatedAt) > DateTime.toEpochMillis(latest.updatedAt)
        ? subagent
        : latest,
    first,
  );
  // Ordinal, not array position: a reordered queue can leave the projection's runs out of order.
  // Queued and never-started runs have not replaced anything yet.
  const latestStartedRun = projection.runs.reduce<Projection["runs"][number] | null>(
    (latest, run) =>
      run.startedAt !== null &&
      !rolledBackRunIds.has(run.id) &&
      (latest === null || run.ordinal > latest.ordinal)
        ? run
        : latest,
    null,
  );
  const latestStartedRunHasAgents =
    latestStartedRun !== null &&
    eligible.some((subagent) => subagent.runId === latestStartedRun.id);
  const runId =
    activeRun?.id ?? (latestStartedRunHasAgents ? latestStartedRun.id : latestUpdated.runId);
  const subagents = copySorted(
    eligible.filter(
      (subagent) =>
        subagent.runId === runId ||
        isActiveSubagentStatus(subagent.status) ||
        subagent.workflow !== undefined,
    ),
    (left, right) => orderKey(left) - orderKey(right) || left.id.localeCompare(right.id),
  );
  if (subagents.length === 0) return null;

  let liveCount = 0;
  let settledCount = 0;
  for (const subagent of subagents) {
    if (isActiveSubagentStatus(subagent.status)) liveCount += 1;
    else if (isTerminalSubagentStatus(subagent.status)) settledCount += 1;
  }
  return {
    runId,
    turnActive: activeRun !== null,
    latestTurn: runId === null || latestStartedRun === null || runId === latestStartedRun.id,
    subagents,
    liveCount,
    settledCount,
  };
}

function agentTabIdentity(subagent: Subagent): string {
  if (subagent.childThreadId !== null) return `child:${subagent.childThreadId}`;
  if (subagent.remoteChild !== undefined) {
    return `remote:${subagent.remoteChild.environmentId}:${subagent.remoteChild.threadId}`;
  }
  return `node:${subagent.id}`;
}

function isLaterSubagentRecord(candidate: Subagent, existing: Subagent): boolean {
  const candidateOrder = orderKey(candidate);
  const existingOrder = orderKey(existing);
  if (candidateOrder !== existingOrder) return candidateOrder > existingOrder;
  const candidateUpdated = DateTime.toEpochMillis(candidate.updatedAt);
  const existingUpdated = DateTime.toEpochMillis(existing.updatedAt);
  if (candidateUpdated !== existingUpdated) return candidateUpdated > existingUpdated;
  if (isActiveSubagentStatus(candidate.status) !== isActiveSubagentStatus(existing.status)) {
    return isActiveSubagentStatus(candidate.status);
  }
  return candidate.id.localeCompare(existing.id) > 0;
}

export function deriveThreadAgentTabs(
  projection: Pick<Projection, "runs" | "subagents">,
): ThreadTurnSubagents | null {
  const turn = deriveThreadTurnSubagents({
    ...projection,
    subagents: projection.subagents.filter(
      (agent) => agent.origin === "app_owned" && agent.createdBy === "user",
    ),
  });
  if (turn === null) return null;
  const eligible = turn.subagents.filter(
    (agent) =>
      ((turn.turnActive || turn.latestTurn) && agent.runId === turn.runId) ||
      isActiveSubagentStatus(agent.status) ||
      agent.workflow !== undefined,
  );
  if (eligible.length === 0) return null;
  const subagents: Subagent[] = [];
  const indexByIdentity = new Map<string, number>();
  for (const agent of eligible) {
    const identity = agentTabIdentity(agent);
    const existingIndex = indexByIdentity.get(identity);
    if (existingIndex === undefined) {
      indexByIdentity.set(identity, subagents.length);
      subagents.push(agent);
    } else if (isLaterSubagentRecord(agent, subagents[existingIndex]!)) {
      subagents[existingIndex] = agent;
    }
  }
  let liveCount = 0;
  let settledCount = 0;
  for (const subagent of subagents) {
    if (isActiveSubagentStatus(subagent.status)) liveCount += 1;
    else if (isTerminalSubagentStatus(subagent.status)) settledCount += 1;
  }
  return { ...turn, subagents, liveCount, settledCount };
}

export function resolveSubagentPillSegment(
  turn: ThreadTurnSubagents | null,
  t: UiTranslator = translateUi.bind(null, "en"),
): SubagentPillSegment | null {
  if (turn === null) return null;
  // Finished agents stay reachable until a later turn replaces them; workflows always stay reachable.
  if (
    !turn.turnActive &&
    !turn.latestTurn &&
    turn.liveCount === 0 &&
    !turn.subagents.some((subagent) => subagent.workflow !== undefined)
  ) {
    return null;
  }
  const total = turn.subagents.length;
  if (turn.liveCount > 0) {
    return {
      label: `${turn.liveCount}/${total}`,
      accessibilityLabel: t(
        total === 1 ? "{count} of {total} agent working" : "{count} of {total} agents working",
        {
          count: turn.liveCount,
          total,
        },
      ),
    };
  }
  return {
    label: t("{count} done", { count: turn.settledCount }),
    accessibilityLabel: t(turn.settledCount === 1 ? "{count} agent done" : "{count} agents done", {
      count: turn.settledCount,
    }),
  };
}
