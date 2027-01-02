import {
  computeAgentSnapshotRevision,
  type Agent,
  type AgentRef,
  type AgentSnapshot,
  type EnvironmentId,
  type PeerModelCatalogEntry,
  type VirtualModel,
} from "@t3tools/contracts";
import type { AgentWorkspaceMode } from "@t3tools/shared/agentRouting";

import type { EnvironmentPresentation } from "../state/environments";

export interface CatalogAgentEntry {
  readonly ref: AgentRef;
  readonly agent: Agent;
  readonly ownerLabel: string;
  readonly isLocal: boolean;
  readonly virtualModel?: VirtualModel | undefined;
}

export function agentRefsMatch(
  left: AgentRef | null | undefined,
  right: AgentRef | null | undefined,
): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return left.ownerEnvironmentId === right.ownerEnvironmentId && left.agentId === right.agentId;
}

export function buildAvailableAgentsCatalog(input: {
  readonly activeEnvironmentId: EnvironmentId;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly peerEnvironments: ReadonlyArray<PeerModelCatalogEntry>;
}): ReadonlyArray<CatalogAgentEntry> {
  const result: CatalogAgentEntry[] = [];
  const seen = new Set<string>();

  const push = (
    ownerEnvironmentId: EnvironmentId,
    ownerLabel: string,
    agent: Agent,
    virtualModel: VirtualModel | undefined,
  ) => {
    const key = `${ownerEnvironmentId}\u0000${agent.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push({
      ref: { ownerEnvironmentId, agentId: agent.id },
      agent,
      ownerLabel,
      isLocal: ownerEnvironmentId === input.activeEnvironmentId,
      virtualModel,
    });
  };

  for (const env of input.environments) {
    if (env.connection.phase !== "connected") continue;
    const settings = env.serverConfig?.settings;
    if (!settings?.agents) continue;
    for (const agent of Object.values(settings.agents)) {
      const vm =
        agent.model.kind === "virtual"
          ? settings.virtualModels?.[agent.model.virtualModelId]
          : undefined;
      push(env.environmentId, env.label, agent, vm);
    }
  }

  for (const peer of input.peerEnvironments) {
    if (!peer.agents?.length) continue;
    for (const agent of peer.agents) {
      const vm =
        agent.model.kind === "virtual"
          ? peer.virtualModels?.[agent.model.virtualModelId]
          : undefined;
      push(peer.environmentId, peer.label, agent, vm);
    }
  }

  return result.toSorted((left, right) => {
    if (left.isLocal !== right.isLocal) return left.isLocal ? -1 : 1;
    return (
      left.agent.name.localeCompare(right.agent.name) ||
      left.ownerLabel.localeCompare(right.ownerLabel) ||
      left.ref.agentId.localeCompare(right.ref.agentId)
    );
  });
}

export function resolveAgentEntry(
  agentRef: AgentRef | null | undefined,
  catalog: ReadonlyArray<CatalogAgentEntry>,
): CatalogAgentEntry | null {
  if (!agentRef) return null;
  return catalog.find((entry) => agentRefsMatch(entry.ref, agentRef)) ?? null;
}

export function buildAgentSnapshotFromAgent(ref: AgentRef, agent: Agent): AgentSnapshot {
  const virtualModelId = agent.model.kind === "virtual" ? agent.model.virtualModelId : undefined;
  const revision = computeAgentSnapshotRevision({
    name: agent.name,
    instructions: agent.instructions,
    skills: agent.skills,
    mcp: agent.mcp,
    virtualModelId,
  });
  return {
    ref,
    revision,
    name: agent.name,
    ...(agent.instructions !== undefined ? { instructions: agent.instructions } : {}),
    ...(agent.skills !== undefined ? { skills: agent.skills } : {}),
    ...(agent.mcp !== undefined ? { mcp: agent.mcp } : {}),
    ...(virtualModelId !== undefined ? { virtualModelId } : {}),
  };
}

export function resolveDraftAgentWorkspaceMode(input: {
  readonly isScratch: boolean;
  readonly envMode: "local" | "worktree";
  readonly worktreePath: string | null;
  readonly startFromOrigin: boolean;
}): AgentWorkspaceMode {
  if (input.isScratch) return "scratch";
  if (input.worktreePath !== null) return "existing_worktree";
  if (input.envMode === "worktree") {
    return input.startFromOrigin ? "worktree_from_origin" : "worktree_local_base";
  }
  return "local";
}
