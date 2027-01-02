import {
  type Agent,
  type AgentRef,
  type AgentSnapshot,
  computeAgentSnapshotRevision,
  type EnvironmentId,
  type PeerModelCatalogEntry,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
  type SkillSyncedState,
  type UsageLimitSourceSnapshots,
  type VirtualModel,
  type VirtualModelStrategy,
} from "@t3tools/contracts";
import {
  type AgentRouteEnvironmentState,
  type AgentRouteProviderState,
  type AgentWorkspaceMode,
  type ExecutionCandidate,
  resolveAgentRoute,
  type ResolveAgentRouteResult,
} from "@t3tools/shared/agentRouting";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import type { SelfInvocation } from "@t3tools/shared/nodeRuntime";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { virtualModelTargets } from "@t3tools/shared/virtualModels";

import { collectAvailableSkillNames } from "../mcp/resolveAgentTools.ts";
import {
  MEITUAN_SSO_MCP_SERVER_NAME,
  resolveBuiltInMeituanMcpServers,
} from "../meituan/meituanSsoMcpRegistration.ts";
import { resolveProviderQuotaStatus } from "../peer/CrossEnvironmentModelSelection.ts";

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

interface LocalAgentCapabilities {
  readonly availableSkills: ReadonlyArray<string>;
  readonly availableMcpServers: ReadonlyArray<string>;
  readonly projectDisabledSkills: ReadonlyArray<string>;
  readonly projectDisabledMcpServers: ReadonlyArray<string>;
}

export function collectLocalAgentCapabilities(input: {
  readonly localEnvironmentId?: EnvironmentId | undefined;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly cwd?: string | undefined;
  readonly syncedState?: SkillSyncedState | undefined;
  readonly selfInvocation?: SelfInvocation | undefined;
}): LocalAgentCapabilities {
  const builtIn = resolveBuiltInMeituanMcpServers(input.settings, input.selfInvocation);
  const effectiveSettings =
    builtIn.length === 0 || Object.hasOwn(input.settings.mcpServers, MEITUAN_SSO_MCP_SERVER_NAME)
      ? input.settings
      : {
          ...input.settings,
          mcpServers: {
            ...input.settings.mcpServers,
            [MEITUAN_SSO_MCP_SERVER_NAME]: { enabled: true, transport: builtIn[0]!.transport },
          },
        };
  const resolvedProject = resolveProjectSettings(effectiveSettings, input.projectId).settings;

  const availableMcpServers = Object.entries(resolvedProject.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name]) => name)
    .sort(compareStrings);
  const projectDisabledMcpServers = Object.entries(resolvedProject.mcpServers)
    .filter(([, server]) => !server.enabled)
    .map(([name]) => name)
    .sort(compareStrings);

  const disabledManagedSkillIds = new Set(resolvedProject.disabledManagedSkillIds);
  const managedSkillNames: Array<string> = [];
  if (input.syncedState !== undefined) {
    const targetEnvId = input.localEnvironmentId ?? input.syncedState.environmentId;
    const definitionsById = new Map(
      input.syncedState.definitions
        .filter((definition) => definition.deleted.value === null)
        .map((definition) => [definition.id, definition]),
    );
    const releasesByKey = new Map(
      input.syncedState.releases.map((release) => [
        `${release.skillId}\0${release.digest}`,
        release,
      ]),
    );
    for (const installation of input.syncedState.installations) {
      if (installation.environmentId !== targetEnvId) continue;
      if (installation.installedDigest === null) continue;
      if (disabledManagedSkillIds.has(installation.skillId)) continue;
      const definition = definitionsById.get(installation.skillId);
      if (definition === undefined) continue;
      const release = releasesByKey.get(`${installation.skillId}\0${installation.installedDigest}`);
      const names = [
        definition.id,
        definition.meta.value.name,
        ...(release === undefined ? [] : [release.declaredName]),
      ];
      if (names.some((name) => isSkillDisabled(resolvedProject.disabledSkills, name))) {
        continue;
      }
      managedSkillNames.push(...names);
    }
  }

  const availableSkills = collectAvailableSkillNames(
    input.providers,
    input.cwd,
    managedSkillNames,
  ).filter((name) => !isSkillDisabled(resolvedProject.disabledSkills, name));

  return {
    availableSkills,
    availableMcpServers,
    projectDisabledSkills: resolvedProject.disabledSkills,
    projectDisabledMcpServers,
  };
}

export interface ResolvedAgentDefinition {
  readonly ref: AgentRef;
  readonly agent: Agent;
  readonly snapshot: AgentSnapshot;
  readonly strategy: VirtualModelStrategy;
  readonly candidates: ReadonlyArray<ExecutionCandidate>;
}

function buildAgentSnapshot(ref: AgentRef, agent: Agent): AgentSnapshot {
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
    ...(agent.instructions === undefined ? {} : { instructions: agent.instructions }),
    ...(agent.skills === undefined ? {} : { skills: agent.skills }),
    ...(agent.mcp === undefined ? {} : { mcp: agent.mcp }),
    ...(virtualModelId === undefined ? {} : { virtualModelId }),
  };
}

export function resolveAgentDefinition(input: {
  readonly ref: AgentRef;
  readonly localEnvironmentId: EnvironmentId;
  readonly localSettings: ServerSettings;
  readonly peerCatalogs: ReadonlyArray<PeerModelCatalogEntry>;
}): ResolvedAgentDefinition | null {
  let agent: Agent | undefined;
  let virtualModels: Readonly<Record<string, VirtualModel>> | undefined;

  if (input.ref.ownerEnvironmentId === input.localEnvironmentId) {
    agent = input.localSettings.agents?.[input.ref.agentId];
    virtualModels = input.localSettings.virtualModels ?? undefined;
  } else {
    const ownerCatalog = input.peerCatalogs.find(
      (entry) => entry.environmentId === input.ref.ownerEnvironmentId,
    );
    if (!ownerCatalog) return null;
    agent = ownerCatalog.agents?.find((candidate) => candidate.id === input.ref.agentId);
    virtualModels = ownerCatalog.virtualModels;
  }

  if (!agent) return null;

  const snapshot = buildAgentSnapshot(input.ref, agent);
  if (agent.model.kind === "direct") {
    const target = agent.model.target;
    return {
      ref: input.ref,
      agent,
      snapshot,
      strategy: "failover",
      candidates: [
        {
          environmentId: target.environmentId ?? input.ref.ownerEnvironmentId,
          instanceId: target.instanceId,
          model: target.model,
          ...(target.options === undefined ? {} : { options: target.options }),
          weight: target.weight ?? 1,
        },
      ],
    };
  }

  const virtualModel = virtualModels?.[agent.model.virtualModelId];
  if (!virtualModel) {
    return {
      ref: input.ref,
      agent,
      snapshot,
      strategy: "failover",
      candidates: [],
    };
  }
  const targets = virtualModelTargets(virtualModel, input.ref.ownerEnvironmentId);
  return {
    ref: input.ref,
    agent,
    snapshot,
    strategy: virtualModel.strategy ?? "failover",
    candidates: targets,
  };
}

export function buildAgentRouteEnvironments(input: {
  readonly localEnvironmentId: EnvironmentId;
  readonly localProviders: ReadonlyArray<ServerProvider>;
  readonly localSettings?: ServerSettings | undefined;
  readonly localProjectId?: ProjectId | null | undefined;
  readonly localUsageLimitSources?: UsageLimitSourceSnapshots | undefined;
  readonly nowMs?: number | undefined;
  readonly localAvailableSkills?: ReadonlyArray<string> | undefined;
  readonly localAvailableMcpServers?: ReadonlyArray<string> | undefined;
  readonly localProjectDisabledSkills?: ReadonlyArray<string> | undefined;
  readonly localProjectDisabledMcpServers?: ReadonlyArray<string> | undefined;
  readonly peerCatalogs: ReadonlyArray<PeerModelCatalogEntry>;
  readonly matchingRepoEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<string> | undefined;
}): Record<string, AgentRouteEnvironmentState> {
  const environments: Record<string, AgentRouteEnvironmentState> = {};

  const localProviders: Record<string, AgentRouteProviderState> = {};
  for (const provider of input.localProviders) {
    const capable =
      input.orchestrationCapableInstanceIds === undefined ||
      input.orchestrationCapableInstanceIds.has(provider.instanceId);
    const projectEnabled =
      input.localSettings === undefined
        ? provider.enabled
        : resolveProjectProviderInstanceEnabled(
            input.localSettings,
            input.localProjectId ?? null,
            provider.instanceId,
          );
    const ready = projectEnabled && provider.enabled && provider.status === "ready" && capable;
    const quotaStatus =
      input.localUsageLimitSources === undefined || input.nowMs === undefined
        ? undefined
        : resolveProviderQuotaStatus({
            provider,
            model: null,
            usageLimitSources: input.localUsageLimitSources,
            now: input.nowMs,
          });
    localProviders[provider.instanceId] = {
      ready,
      models: provider.models.map((model) => model.slug),
      ...(quotaStatus === undefined ? {} : { quotaStatus }),
    };
  }
  environments[input.localEnvironmentId] = {
    online: true,
    projectMatched: true,
    providers: localProviders,
    ...(input.localAvailableSkills === undefined
      ? {}
      : { availableSkills: input.localAvailableSkills }),
    ...(input.localAvailableMcpServers === undefined
      ? {}
      : { availableMcpServers: input.localAvailableMcpServers }),
    ...(input.localProjectDisabledSkills === undefined
      ? {}
      : { projectDisabledSkills: input.localProjectDisabledSkills }),
    ...(input.localProjectDisabledMcpServers === undefined
      ? {}
      : { projectDisabledMcpServers: input.localProjectDisabledMcpServers }),
  };

  for (const peer of input.peerCatalogs) {
    const providers: Record<string, AgentRouteProviderState> = {};
    for (const provider of peer.providers) {
      providers[provider.providerInstanceId] = {
        ready: provider.canRunChildTask,
        models: provider.models.map((model) => model.slug),
        quotaStatus: provider.quotaStatus,
      };
    }
    environments[peer.environmentId] = {
      online: peer.status === "reachable",
      ...(input.matchingRepoEnvironmentIds === undefined
        ? {}
        : { projectMatched: input.matchingRepoEnvironmentIds.has(peer.environmentId) }),
      providers,
      ...(peer.availableSkills === undefined ? {} : { availableSkills: peer.availableSkills }),
      ...(peer.availableMcpServers === undefined
        ? {}
        : { availableMcpServers: peer.availableMcpServers }),
    };
  }

  return environments;
}

export function routeResolvedAgent(input: {
  readonly resolved: ResolvedAgentDefinition;
  readonly localEnvironmentId: EnvironmentId;
  readonly workspaceMode: AgentWorkspaceMode;
  readonly environments: Readonly<Record<string, AgentRouteEnvironmentState>>;
  readonly environmentSelection?: "auto" | "manual" | undefined;
  readonly lockedEnvironmentId?: EnvironmentId | undefined;
  readonly selectionCursor?: number | undefined;
  readonly nowMs?: number | undefined;
}): ResolveAgentRouteResult {
  return resolveAgentRoute({
    candidates: input.resolved.candidates,
    strategy: input.resolved.strategy,
    environmentSelection: input.environmentSelection ?? "auto",
    ...(input.lockedEnvironmentId === undefined
      ? {}
      : { lockedEnvironmentId: input.lockedEnvironmentId }),
    workspaceMode: input.workspaceMode,
    currentEnvironmentId: input.localEnvironmentId,
    environments: input.environments,
    skillsScope: input.resolved.agent.skills,
    mcpScope: input.resolved.agent.mcp,
    selectionCursor: input.selectionCursor,
    nowMs: input.nowMs,
  });
}
