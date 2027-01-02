import {
  type Agent,
  type AgentRef,
  type AgentSnapshot,
  computeAgentSnapshotRevision,
  type EnvironmentId,
  type PeerCatalogQuotaStatus,
  type PeerModelCatalogEntry,
  type ProjectId,
  type ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
  type SkillSyncedState,
  type TagId,
  type TagRegistrySnapshot,
  type ThreadToolOverrides,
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
import { type LocalSkillPackage, resolveEffectiveSkills } from "@t3tools/shared/effectiveSkills";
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

function collectProviderManagedSkillNames(input: {
  readonly localEnvironmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly provider: ServerProvider | undefined;
  readonly syncedState: SkillSyncedState;
  readonly tagSnapshot?: TagRegistrySnapshot | undefined;
  readonly activeTagIds?: ReadonlySet<TagId> | undefined;
  readonly toolOverrides?: ThreadToolOverrides | undefined;
}): ReadonlyArray<string> {
  const definitionsById = new Map(
    input.syncedState.definitions
      .filter((definition) => definition.deleted.value === null)
      .map((definition) => [definition.id, definition]),
  );
  const installationsBySkillId = new Map(
    input.syncedState.installations
      .filter((installation) => installation.environmentId === input.localEnvironmentId)
      .map((installation) => [installation.skillId, installation]),
  );
  const localPackages: ReadonlyArray<LocalSkillPackage> = input.syncedState.releases.map(
    (release) => ({
      release,
      packageDir: `/skills/versions/${release.skillId}/${release.digest}`,
    }),
  );
  const tagsById = new Map((input.tagSnapshot?.tags ?? []).map((tag) => [tag.id, tag]));
  const projectOverrides =
    input.projectId === null ? undefined : input.settings.projectSettingsOverrides[input.projectId];
  const effective = resolveEffectiveSkills({
    currentEnvironmentId: input.localEnvironmentId,
    peerTrusted: true,
    bridgeOptedIn: input.settings.skillSyncBridgeOptIn === true,
    provider: input.provider?.driver ?? "acp",
    definitions: input.syncedState.definitions,
    installationsBySkillId,
    localPackages,
    tagsById,
    ...(input.activeTagIds === undefined ? {} : { activeTagIds: input.activeTagIds }),
    environmentDisabledManagedSkillIds: input.settings.disabledManagedSkillIds,
    projectDisabledManagedSkillIds: projectOverrides?.disabledManagedSkillIds,
    environmentDisabledSkills: input.settings.disabledSkills,
    projectDisabledSkills: projectOverrides?.disabledSkills,
    threadToolOverrides: input.toolOverrides,
  });

  const names: Array<string> = [];
  for (const skill of effective.skills) {
    if (skill.origin !== "managed" || !skill.eligible || !skill.enabled) continue;
    const definition = definitionsById.get(skill.skillId);
    names.push(
      skill.skillId,
      ...(definition === undefined ? [] : [definition.meta.value.name]),
      skill.declaredName,
      skill.invocationName,
      ...skill.aliases,
    );
  }
  return names;
}

export function collectLocalAgentCapabilities(input: {
  readonly localEnvironmentId?: EnvironmentId | undefined;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly targetProviderInstanceId?: ProviderInstanceId | undefined;
  readonly cwd?: string | undefined;
  readonly syncedState?: SkillSyncedState | undefined;
  readonly tagSnapshot?: TagRegistrySnapshot | undefined;
  readonly activeTagIds?: ReadonlySet<TagId> | undefined;
  readonly toolOverrides?: ThreadToolOverrides | undefined;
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

  const threadMcpOverrides = input.toolOverrides?.mcpServers;
  const threadDisabledMcp = new Set<string>();
  if (threadMcpOverrides !== undefined) {
    for (const [name, enabled] of Object.entries(threadMcpOverrides)) {
      if (enabled === false) threadDisabledMcp.add(name);
    }
  }
  const availableMcpServers = Object.entries(resolvedProject.mcpServers)
    .filter(([name, server]) => server.enabled && !threadDisabledMcp.has(name))
    .map(([name]) => name)
    .sort(compareStrings);
  const projectDisabledMcpSet = new Set<string>(
    Object.entries(resolvedProject.mcpServers)
      .filter(([, server]) => !server.enabled)
      .map(([name]) => name),
  );
  for (const name of threadDisabledMcp) {
    if (Object.hasOwn(resolvedProject.mcpServers, name)) {
      projectDisabledMcpSet.add(name);
    }
  }
  const projectDisabledMcpServers = Array.from(projectDisabledMcpSet).sort(compareStrings);

  const threadSkillOverrides = input.toolOverrides?.skills;
  const disabledSkillsSet = new Set<string>(resolvedProject.disabledSkills);
  if (threadSkillOverrides !== undefined) {
    for (const [name, enabled] of Object.entries(threadSkillOverrides)) {
      if (enabled === false) {
        disabledSkillsSet.add(name);
      }
    }
  }
  const projectDisabledSkills = Array.from(disabledSkillsSet).sort(compareStrings);

  const scopedProviders =
    input.targetProviderInstanceId === undefined
      ? input.providers
      : input.providers.filter(
          (provider) => provider.instanceId === input.targetProviderInstanceId,
        );
  const managedSkillNames: Array<string> = [];
  if (input.syncedState !== undefined) {
    const targetEnvId = input.localEnvironmentId ?? input.syncedState.environmentId;
    const providersToEvaluate: ReadonlyArray<ServerProvider | undefined> =
      input.targetProviderInstanceId !== undefined
        ? [scopedProviders[0]]
        : scopedProviders.length > 0
          ? scopedProviders
          : [undefined];
    for (const provider of providersToEvaluate) {
      managedSkillNames.push(
        ...collectProviderManagedSkillNames({
          localEnvironmentId: targetEnvId,
          settings: input.settings,
          projectId: input.projectId,
          provider,
          syncedState: input.syncedState,
          tagSnapshot: input.tagSnapshot,
          activeTagIds: input.activeTagIds,
          toolOverrides: input.toolOverrides,
        }),
      );
    }
  }

  const availableSkills = collectAvailableSkillNames(
    scopedProviders.map((provider) =>
      Array.isArray(provider.skills) ? provider : ({ ...provider, skills: [] } as ServerProvider),
    ),
    input.cwd,
    managedSkillNames,
  ).filter((name) => !isSkillDisabled(projectDisabledSkills, name));

  return {
    availableSkills,
    availableMcpServers,
    projectDisabledSkills,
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
  readonly localAvailableSkillsByProvider?:
    | Readonly<Record<string, ReadonlyArray<string>>>
    | undefined;
  readonly localAvailableMcpServers?: ReadonlyArray<string> | undefined;
  readonly localProjectDisabledSkills?: ReadonlyArray<string> | undefined;
  readonly localProjectDisabledMcpServers?: ReadonlyArray<string> | undefined;
  readonly localSyncedState?: SkillSyncedState | undefined;
  readonly localCwd?: string | undefined;
  readonly localTagSnapshot?: TagRegistrySnapshot | undefined;
  readonly localActiveTagIds?: ReadonlySet<TagId> | undefined;
  readonly localToolOverrides?: ThreadToolOverrides | undefined;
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
    let modelQuotaStatuses: Record<string, PeerCatalogQuotaStatus> | undefined;
    if (input.localUsageLimitSources !== undefined && input.nowMs !== undefined) {
      const perModel: Record<string, PeerCatalogQuotaStatus> = {};
      for (const model of provider.models) {
        perModel[model.slug] = resolveProviderQuotaStatus({
          provider,
          model: model.slug,
          usageLimitSources: input.localUsageLimitSources,
          now: input.nowMs,
        });
      }
      if (Object.keys(perModel).length > 0) {
        modelQuotaStatuses = perModel;
      }
    }
    const providerAvailableSkills =
      input.localAvailableSkillsByProvider !== undefined &&
      Object.hasOwn(input.localAvailableSkillsByProvider, provider.instanceId)
        ? input.localAvailableSkillsByProvider[provider.instanceId]
        : input.localSettings !== undefined &&
            (input.localSyncedState !== undefined ||
              Array.isArray(provider.skills) ||
              Array.isArray(provider.workspaceSnapshots))
          ? collectLocalAgentCapabilities({
              localEnvironmentId: input.localEnvironmentId,
              settings: input.localSettings,
              projectId: input.localProjectId ?? null,
              providers: input.localProviders,
              targetProviderInstanceId: provider.instanceId,
              ...(input.localCwd === undefined ? {} : { cwd: input.localCwd }),
              ...(input.localSyncedState === undefined
                ? {}
                : { syncedState: input.localSyncedState }),
              ...(input.localTagSnapshot === undefined
                ? {}
                : { tagSnapshot: input.localTagSnapshot }),
              ...(input.localActiveTagIds === undefined
                ? {}
                : { activeTagIds: input.localActiveTagIds }),
              ...(input.localToolOverrides === undefined
                ? {}
                : { toolOverrides: input.localToolOverrides }),
            }).availableSkills
          : undefined;
    localProviders[provider.instanceId] = {
      ready,
      models: provider.models.map((model) => model.slug),
      ...(quotaStatus === undefined ? {} : { quotaStatus }),
      ...(modelQuotaStatuses === undefined ? {} : { modelQuotaStatuses }),
      ...(providerAvailableSkills === undefined
        ? {}
        : { availableSkills: providerAvailableSkills }),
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
      let modelQuotaStatuses: Record<string, PeerCatalogQuotaStatus> | undefined;
      for (const model of provider.models) {
        if (model.quotaStatus === undefined) continue;
        modelQuotaStatuses ??= {};
        modelQuotaStatuses[model.slug] = model.quotaStatus;
      }
      providers[provider.providerInstanceId] = {
        ready: provider.canRunChildTask,
        models: provider.models.map((model) => model.slug),
        quotaStatus: provider.quotaStatus,
        ...(modelQuotaStatuses === undefined ? {} : { modelQuotaStatuses }),
      };
    }
    environments[peer.environmentId] = {
      online: peer.status === "reachable" && peer.access !== "read-only",
      ...(input.matchingRepoEnvironmentIds === undefined
        ? {}
        : { projectMatched: input.matchingRepoEnvironmentIds.has(peer.environmentId) }),
      providers,
      // Peer catalog lacks target project/tag/workspace context; defer remote skill checks to launch.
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
