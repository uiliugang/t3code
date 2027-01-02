import type {
  EnvironmentId,
  PeerCatalogQuotaStatus,
  ProviderInstanceId,
  ProviderOptionSelections,
  ToolScope,
  VirtualModelStrategy,
} from "@t3tools/contracts";

import { compileToolScope } from "./agentToolsScope.ts";

export const DEFAULT_LOAD_SAMPLE_MAX_AGE_MS = 15_000;
const STALE_LOAD_NEUTRAL_FACTOR = 0.75;
const MAX_BALANCED_STEP = 1_000;

export type AgentWorkspaceMode =
  | "scratch"
  | "worktree_from_origin"
  | "local"
  | "existing_worktree"
  | "worktree_local_base";

export interface ExecutionCandidate {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly options?: ProviderOptionSelections;
  readonly weight: number;
}

export interface AgentRouteProviderState {
  readonly ready: boolean;
  readonly models?: ReadonlyArray<string> | undefined;
  readonly quotaStatus?: PeerCatalogQuotaStatus | undefined;
  readonly modelQuotaStatuses?: Readonly<Record<string, PeerCatalogQuotaStatus>> | undefined;
  readonly availableSkills?: ReadonlyArray<string> | undefined;
  readonly cooldownUntilMs?: number | undefined;
}

export interface AgentRouteEnvironmentState {
  readonly online: boolean;
  readonly projectMatched?: boolean | undefined;
  readonly providers?: Readonly<Record<string, AgentRouteProviderState>> | undefined;
  readonly loadScore?: number | undefined;
  readonly loadSampleAgeMs?: number | undefined;
  readonly availableSkills?: ReadonlyArray<string> | undefined;
  readonly availableMcpServers?: ReadonlyArray<string> | undefined;
  readonly projectDisabledSkills?: ReadonlyArray<string> | undefined;
  readonly projectDisabledMcpServers?: ReadonlyArray<string> | undefined;
}

export type AgentRouteExclusionReason =
  | "manual_lock"
  | "workspace_pinned"
  | "environment_offline"
  | "project_mismatch"
  | "provider_unavailable"
  | "model_unavailable"
  | "quota_exhausted"
  | "cooldown"
  | "missing_required_skills"
  | "missing_required_mcp";

export interface AgentRouteExclusion {
  readonly candidate: ExecutionCandidate;
  readonly reason: AgentRouteExclusionReason;
  readonly missing?: ReadonlyArray<string> | undefined;
}

export interface AgentRouteDegradedWarning {
  readonly candidate: ExecutionCandidate;
  readonly kind: "skills" | "mcp";
  readonly missingOptional: ReadonlyArray<string>;
}

export interface ResolveAgentRouteInput {
  readonly candidates: ReadonlyArray<ExecutionCandidate>;
  readonly strategy: VirtualModelStrategy;
  readonly environmentSelection: "auto" | "manual";
  readonly lockedEnvironmentId?: EnvironmentId | undefined;
  readonly workspaceMode: AgentWorkspaceMode;
  readonly currentEnvironmentId: EnvironmentId;
  readonly environments: Readonly<Record<string, AgentRouteEnvironmentState>>;
  readonly skillsScope?: ToolScope | undefined;
  readonly mcpScope?: ToolScope | undefined;
  readonly selectionCursor?: number | undefined;
  readonly nowMs?: number | undefined;
  readonly maxLoadSampleAgeMs?: number | undefined;
}

export interface ResolveAgentRouteResult {
  readonly selected: ExecutionCandidate | null;
  readonly fallbacks: ReadonlyArray<ExecutionCandidate>;
  readonly excludedReasons: ReadonlyArray<AgentRouteExclusion>;
  readonly degradedWarnings: ReadonlyArray<AgentRouteDegradedWarning>;
}

function isWorkspaceModeCrossMachineEligible(mode: AgentWorkspaceMode): boolean {
  return mode === "scratch" || mode === "worktree_from_origin";
}

function projectPermittedList(
  available: ReadonlyArray<string>,
  disabled: ReadonlyArray<string> | undefined,
  caseInsensitive: boolean,
): ReadonlyArray<string> {
  if (!disabled || disabled.length === 0) return available;
  const normalize = caseInsensitive
    ? (name: string) => name.trim().toLowerCase()
    : (name: string) => name.trim();
  const disabledSet = new Set(disabled.map(normalize));
  return available.filter((name) => !disabledSet.has(normalize(name)));
}

function effectiveLoadFactor(
  env: AgentRouteEnvironmentState,
  maxLoadSampleAgeMs: number,
  multiEnvironment: boolean,
): number {
  if (!multiEnvironment) return 1;
  const hasFreshLoad =
    env.loadScore !== undefined &&
    Number.isFinite(env.loadScore) &&
    env.loadSampleAgeMs !== undefined &&
    Number.isFinite(env.loadSampleAgeMs) &&
    env.loadSampleAgeMs >= 0 &&
    env.loadSampleAgeMs <= maxLoadSampleAgeMs;
  if (!hasFreshLoad) return STALE_LOAD_NEUTRAL_FACTOR;
  const clamped = Math.min(1, Math.max(0, env.loadScore!));
  return Math.max(0.1, 1 - clamped * 0.8);
}

// Smooth weighted round-robin keeps fractional load-adjusted weights deterministic and spreads
// traffic across both same-machine models and idle remote machines.
function selectBalancedIndex(weights: ReadonlyArray<number>, cursor: number): number {
  if (weights.length <= 1) return 0;
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  if (!(totalWeight > 0) || !Number.isFinite(totalWeight)) return 0;
  const step = Math.abs(Math.trunc(cursor)) % MAX_BALANCED_STEP;
  const current = new Array<number>(weights.length).fill(0);
  let selected = 0;
  for (let i = 0; i <= step; i += 1) {
    let bestIndex = 0;
    let bestValue = -Infinity;
    for (let j = 0; j < weights.length; j += 1) {
      current[j] = (current[j] ?? 0) + (weights[j] ?? 0);
      if (current[j]! > bestValue) {
        bestValue = current[j]!;
        bestIndex = j;
      }
    }
    current[bestIndex] = (current[bestIndex] ?? 0) - totalWeight;
    selected = bestIndex;
  }
  return selected;
}

export function resolveAgentRoute(input: ResolveAgentRouteInput): ResolveAgentRouteResult {
  const nowMs = input.nowMs ?? 0;
  const maxLoadSampleAgeMs = input.maxLoadSampleAgeMs ?? DEFAULT_LOAD_SAMPLE_MAX_AGE_MS;
  const allowCrossMachine = isWorkspaceModeCrossMachineEligible(input.workspaceMode);

  const eligible: Array<{ readonly candidate: ExecutionCandidate; readonly index: number }> = [];
  const excludedReasons: Array<AgentRouteExclusion> = [];
  const degradedWarnings: Array<AgentRouteDegradedWarning> = [];

  for (let index = 0; index < input.candidates.length; index += 1) {
    const candidate = input.candidates[index]!;

    if (
      input.environmentSelection === "manual" &&
      candidate.environmentId !== input.lockedEnvironmentId
    ) {
      excludedReasons.push({ candidate, reason: "manual_lock" });
      continue;
    }

    if (!allowCrossMachine && candidate.environmentId !== input.currentEnvironmentId) {
      excludedReasons.push({ candidate, reason: "workspace_pinned" });
      continue;
    }

    const env = Object.hasOwn(input.environments, candidate.environmentId)
      ? input.environments[candidate.environmentId]
      : undefined;
    if (!env || !env.online) {
      excludedReasons.push({ candidate, reason: "environment_offline" });
      continue;
    }

    if (env.projectMatched === false) {
      excludedReasons.push({ candidate, reason: "project_mismatch" });
      continue;
    }

    let matchedProvider: AgentRouteProviderState | undefined;
    if (env.providers !== undefined) {
      const provider = Object.hasOwn(env.providers, candidate.instanceId)
        ? env.providers[candidate.instanceId]
        : undefined;
      if (!provider || !provider.ready) {
        excludedReasons.push({ candidate, reason: "provider_unavailable" });
        continue;
      }
      matchedProvider = provider;
      if (provider.models !== undefined && !provider.models.includes(candidate.model)) {
        excludedReasons.push({ candidate, reason: "model_unavailable" });
        continue;
      }
      const modelQuota =
        provider.modelQuotaStatuses !== undefined &&
        Object.hasOwn(provider.modelQuotaStatuses, candidate.model)
          ? provider.modelQuotaStatuses[candidate.model]
          : undefined;
      if (provider.quotaStatus === "exhausted" || modelQuota === "exhausted") {
        excludedReasons.push({ candidate, reason: "quota_exhausted" });
        continue;
      }
      if (provider.cooldownUntilMs !== undefined && provider.cooldownUntilMs > nowMs) {
        excludedReasons.push({ candidate, reason: "cooldown" });
        continue;
      }
    }

    const candidateWarnings: Array<AgentRouteDegradedWarning> = [];
    const candidateAvailableSkills = matchedProvider?.availableSkills ?? env.availableSkills;
    if (input.skillsScope !== undefined && candidateAvailableSkills !== undefined) {
      const compiledSkills = compileToolScope({
        scope: input.skillsScope,
        kind: "skills",
        availableNames: candidateAvailableSkills,
        projectPermittedNames: projectPermittedList(
          candidateAvailableSkills,
          env.projectDisabledSkills,
          true,
        ),
      });
      if (compiledSkills.missingRequired.length > 0) {
        excludedReasons.push({
          candidate,
          reason: "missing_required_skills",
          missing: compiledSkills.missingRequired,
        });
        continue;
      }
      if (compiledSkills.missingOptional.length > 0) {
        candidateWarnings.push({
          candidate,
          kind: "skills",
          missingOptional: compiledSkills.missingOptional,
        });
      }
    }

    if (input.mcpScope !== undefined && env.availableMcpServers !== undefined) {
      const compiledMcp = compileToolScope({
        scope: input.mcpScope,
        kind: "mcpServers",
        availableNames: env.availableMcpServers,
        projectPermittedNames: projectPermittedList(
          env.availableMcpServers,
          env.projectDisabledMcpServers,
          false,
        ),
      });
      if (compiledMcp.missingRequired.length > 0) {
        excludedReasons.push({
          candidate,
          reason: "missing_required_mcp",
          missing: compiledMcp.missingRequired,
        });
        continue;
      }
      if (compiledMcp.missingOptional.length > 0) {
        candidateWarnings.push({
          candidate,
          kind: "mcp",
          missingOptional: compiledMcp.missingOptional,
        });
      }
    }

    degradedWarnings.push(...candidateWarnings);
    eligible.push({ candidate, index });
  }

  if (eligible.length === 0) {
    return { selected: null, fallbacks: [], excludedReasons, degradedWarnings };
  }

  if (input.strategy === "failover") {
    return {
      selected: eligible[0]!.candidate,
      fallbacks: eligible.slice(1).map((entry) => entry.candidate),
      excludedReasons,
      degradedWarnings,
    };
  }

  const distinctEnvs = new Set(eligible.map((entry) => entry.candidate.environmentId));
  const multiEnvironment = distinctEnvs.size > 1;
  const effectiveWeights = eligible.map(({ candidate }) => {
    const baseWeight =
      Number.isFinite(candidate.weight) && candidate.weight > 0 ? candidate.weight : 1;
    const env = input.environments[candidate.environmentId]!;
    return baseWeight * effectiveLoadFactor(env, maxLoadSampleAgeMs, multiEnvironment);
  });

  const selectedPos = selectBalancedIndex(effectiveWeights, input.selectionCursor ?? 0);
  const selected = eligible[selectedPos]!.candidate;
  const fallbacks = eligible
    .map((entry, pos) => ({ ...entry, pos, effectiveWeight: effectiveWeights[pos] ?? 0 }))
    .filter((entry) => entry.pos !== selectedPos)
    .sort((left, right) => right.effectiveWeight - left.effectiveWeight || left.index - right.index)
    .map((entry) => entry.candidate);

  return { selected, fallbacks, excludedReasons, degradedWarnings };
}
