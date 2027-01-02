import { useAtomValue } from "@effect/atom-react";
import {
  resolveProjectProviderInstanceEnabled,
  type AgentRef,
  type AgentSnapshot,
  type EnvironmentId,
  type ModelSelection,
  type PeerCatalogQuotaStatus,
  type ServerProvider,
  type UsageLimitSourceSnapshots,
  type VirtualModelStrategy,
} from "@t3tools/contracts";
import {
  resolveAgentRoute,
  type AgentRouteEnvironmentState,
  type AgentRouteProviderState,
  type ExecutionCandidate,
  type ResolveAgentRouteResult,
} from "@t3tools/shared/agentRouting";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { exhaustedProviderQuota } from "@t3tools/shared/usageLimits";
import { virtualModelTargets } from "@t3tools/shared/virtualModels";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { useState } from "react";

import type { DraftSessionState } from "../../composerDraftStore";
import { useNowAfter } from "../../hooks/useDeadline";
import { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import {
  buildAgentSnapshotFromAgent,
  buildAvailableAgentsCatalog,
  resolveAgentEntry,
  resolveDraftAgentWorkspaceMode,
  type CatalogAgentEntry,
} from "../../lib/agentDraft";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { useLinkedEnvironments, usePeerModelCatalog } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { skillAtoms } from "../../state/skills";

interface ManagedSkillEntry {
  readonly skillId: string;
  readonly names: ReadonlyArray<string>;
}

const MANAGED_SKILL_ENTRIES_ATOM = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) => {
    const map = new Map<string, ReadonlyArray<ManagedSkillEntry>>();
    if (!environmentIdsKey) return map;
    for (const id of environmentIdsKey.split("\n")) {
      const environmentId = id as EnvironmentId;
      const config = get(serverEnvironment.configValueAtom(environmentId));
      if (config?.environment.capabilities.skillSync !== true) continue;
      const syncResult = get(skillAtoms.environmentSkillSyncAtom({ environmentId, input: {} }));
      if (!AsyncResult.isSuccess(syncResult)) continue;
      const state = syncResult.value;
      const entries: ManagedSkillEntry[] = [];
      for (const definition of state.definitions) {
        if (definition.deleted.value !== null) continue;
        const installation = state.installations.find(
          (entry) => entry.skillId === definition.id && entry.environmentId === environmentId,
        );
        if (
          !installation ||
          (installation.status !== "installed" && installation.status !== "local-modified")
        ) {
          continue;
        }
        const release =
          (installation.installedDigest !== null
            ? state.releases.find(
                (candidate) =>
                  candidate.skillId === definition.id &&
                  candidate.digest === installation.installedDigest,
              )
            : undefined) ?? state.releases.find((candidate) => candidate.skillId === definition.id);
        const names: string[] = [definition.id, definition.meta.value.name];
        if (release) names.push(release.declaredName);
        entries.push({ skillId: definition.id, names });
      }
      map.set(environmentId, entries);
    }
    return map;
  }),
);

const HOST_LOAD_ATOM = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) => {
    const now = Date.now();
    const map = new Map<string, { loadScore?: number; loadSampleAgeMs?: number }>();
    if (!environmentIdsKey) return { nowMs: now, map };
    for (const id of environmentIdsKey.split("\n")) {
      const environmentId = id as EnvironmentId;
      const result = get(serverEnvironment.hostResources({ environmentId, input: {} }));
      if (result._tag !== "Success") continue;
      const cpu = result.value.cpuUtilization;
      const memUsed =
        result.value.totalMemoryBytes > 0
          ? 1 - result.value.availableMemoryBytes / result.value.totalMemoryBytes
          : undefined;
      const loadScore =
        cpu !== null && memUsed !== undefined
          ? Math.max(cpu, memUsed)
          : cpu !== null
            ? cpu
            : memUsed;
      map.set(environmentId, {
        ...(loadScore !== undefined ? { loadScore } : {}),
        loadSampleAgeMs: Math.max(0, now - result.timestamp),
      });
    }
    return { nowMs: now, map };
  }),
);

export interface DraftAgentRouteState {
  readonly selectedRef: AgentRef | null;
  readonly agentEntry: CatalogAgentEntry | null;
  readonly agentSnapshot: AgentSnapshot | null;
  readonly catalog: ReadonlyArray<CatalogAgentEntry>;
  readonly isVirtualPool: boolean;
  readonly isOverridden: boolean;
  readonly strategy: VirtualModelStrategy | null;
  readonly route: ResolveAgentRouteResult | null;
  readonly resolvedModelSelection: ModelSelection | null;
  readonly resolvedEnvironmentId: EnvironmentId | null;
  readonly warningText: string | null;
  readonly blockedText: string | null;
}

function earliestActiveQuotaResetMs(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly usageLimitSources: UsageLimitSourceSnapshots;
  readonly nowMs: number;
}): number | null {
  let earliest: number | null = null;
  const consider = (
    resetsAt: string | null | undefined,
    usedPercent: number | null | undefined,
  ) => {
    if ((usedPercent ?? 0) < 100 || !resetsAt) return;
    const ms = Date.parse(resetsAt);
    if (!Number.isFinite(ms) || ms <= input.nowMs) return;
    if (earliest === null || ms < earliest) {
      earliest = ms;
    }
  };
  for (const provider of input.providers) {
    if (provider.usageLimits?.unavailable?.reason === "unsupported") continue;
    for (const window of provider.usageLimits?.windows ?? []) {
      if (window.overageAllowed === true) continue;
      consider(window.resetsAt, window.usedPercent);
    }
  }
  for (const source of input.usageLimitSources) {
    if (source.error) continue;
    if (source.kind === "http") {
      for (const account of source.quotaAccounts ?? []) {
        for (const window of account.windows) {
          consider(window.resetsAt, window.usedPercent);
        }
      }
    } else if (source.kind === "cliproxy") {
      for (const account of source.accounts) {
        if (account.usageLimits?.unavailable?.reason === "unsupported") continue;
        for (const window of account.usageLimits?.windows ?? []) {
          if (window.overageAllowed === true) continue;
          consider(window.resetsAt, window.usedPercent);
        }
      }
    }
  }
  return earliest;
}

export function useQuotaNowMs(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly usageLimitSources: UsageLimitSourceSnapshots;
  readonly fallbackNowMs: number;
}): number {
  const [latestMs, setLatestMs] = useState(input.fallbackNowMs);
  const floorMs = Math.max(input.fallbackNowMs, latestMs);
  const nextResetMs = earliestActiveQuotaResetMs({
    providers: input.providers,
    usageLimitSources: input.usageLimitSources,
    nowMs: floorMs,
  });
  const afterResetMs = useNowAfter(nextResetMs);
  const nowMs = Math.max(floorMs, afterResetMs);
  if (nowMs !== latestMs) setLatestMs(nowMs);
  return nowMs;
}

export function buildDirectProviderQuotaState(input: {
  readonly provider: ServerProvider;
  readonly usageLimitSources: UsageLimitSourceSnapshots;
  readonly nowMs: number;
}): {
  readonly quotaStatus: PeerCatalogQuotaStatus;
  readonly modelQuotaStatuses?: Readonly<Record<string, PeerCatalogQuotaStatus>>;
} {
  const providerExhausted =
    exhaustedProviderQuota({
      provider: input.provider,
      model: null,
      usageLimitSources: input.usageLimitSources,
      now: input.nowMs,
    }) !== undefined;
  const modelQuotaStatuses: Record<string, PeerCatalogQuotaStatus> = {};
  for (const model of input.provider.models) {
    if (
      exhaustedProviderQuota({
        provider: input.provider,
        model: model.slug,
        usageLimitSources: input.usageLimitSources,
        now: input.nowMs,
      }) !== undefined
    ) {
      modelQuotaStatuses[model.slug] = "exhausted";
    }
  }
  return {
    quotaStatus: providerExhausted ? "exhausted" : "unknown",
    ...(Object.keys(modelQuotaStatuses).length > 0 ? { modelQuotaStatuses } : {}),
  };
}

function hashDraftCursor(draftId: string | null | undefined): number {
  if (!draftId) return 0;
  let hash = 2166136261;
  for (let i = 0; i < draftId.length; i += 1) {
    hash ^= draftId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function useDraftAgentRoute(input: {
  readonly environmentId: EnvironmentId;
  readonly draftId?: string | null | undefined;
  readonly draftThread: DraftSessionState | null;
  readonly activeProject: EnvironmentProject | null;
  readonly activeProjectIsScratch: boolean;
  readonly composerHasAttachments?: boolean | undefined;
  readonly crossMachineRoutingAllowed?: boolean | undefined;
  readonly activeManagedSkillNames?: ReadonlyArray<string> | undefined;
}): DraftAgentRouteState {
  const gt = useGT();
  const {
    environmentId,
    draftId,
    draftThread,
    activeProject,
    activeProjectIsScratch,
    composerHasAttachments = false,
    crossMachineRoutingAllowed = true,
    activeManagedSkillNames,
  } = input;
  const { environments } = useEnvironments();
  const providersByEnv = useEnvironmentProviders();
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const peerCatalog = usePeerModelCatalog(environmentId, linkedEnvironments.size > 0);
  const logicalProjectEnvironments = useLogicalProjectEnvironments(
    activeProject,
    activeProjectIsScratch,
    true,
    draftThread?.selectedProjectIds,
  );

  const catalog = buildAvailableAgentsCatalog({
    activeEnvironmentId: environmentId,
    environments,
    peerEnvironments: peerCatalog.environments,
  });

  const agentEntry = draftThread?.agentRef
    ? resolveAgentEntry(draftThread.agentRef, catalog)
    : null;

  const candidates: ExecutionCandidate[] = [];
  let strategy: VirtualModelStrategy | null = null;
  if (agentEntry) {
    if (agentEntry.agent.model.kind === "direct") {
      const target = agentEntry.agent.model.target;
      candidates.push({
        environmentId: target.environmentId ?? agentEntry.ref.ownerEnvironmentId,
        instanceId: target.instanceId,
        model: target.model,
        ...(target.options ? { options: target.options } : {}),
        weight: target.weight ?? 1,
      });
      strategy = "failover";
    } else if (agentEntry.virtualModel) {
      strategy = agentEntry.virtualModel.strategy ?? "failover";
      for (const target of virtualModelTargets(
        agentEntry.virtualModel,
        agentEntry.ref.ownerEnvironmentId,
      )) {
        candidates.push({
          environmentId: target.environmentId,
          instanceId: target.instanceId,
          model: target.model,
          ...(target.options ? { options: target.options } : {}),
          weight: target.weight,
        });
      }
    }
  }

  const candidateEnvIds = [...new Set(candidates.map((candidate) => candidate.environmentId))];
  const shouldReadLoad =
    agentEntry !== null && strategy === "balanced" && candidateEnvIds.length > 1;
  const loadState = useAtomValue(HOST_LOAD_ATOM(shouldReadLoad ? candidateEnvIds.join("\n") : ""));
  const loadMap = loadState.map;
  const managedSkillEntriesMap = useAtomValue(
    MANAGED_SKILL_ENTRIES_ATOM(agentEntry !== null ? candidateEnvIds.join("\n") : ""),
  );

  const allDirectProviders: ServerProvider[] = [];
  const allUsageLimitSources: Array<UsageLimitSourceSnapshots[number]> = [];
  let latestQuotaSnapshotMs = loadState.nowMs;
  for (const candidateEnvId of candidateEnvIds) {
    const connectedEnv = environments.find((env) => env.environmentId === candidateEnvId);
    const directProviders = providersByEnv.get(candidateEnvId);
    if (directProviders) {
      for (const provider of directProviders) {
        allDirectProviders.push(provider);
        const checkedAt = provider.usageLimits?.checkedAt;
        if (checkedAt) {
          const parsed = Date.parse(checkedAt);
          if (Number.isFinite(parsed) && parsed > latestQuotaSnapshotMs) {
            latestQuotaSnapshotMs = parsed;
          }
        }
      }
    }
    const sources = connectedEnv?.serverConfig?.usageLimitSources ?? [];
    for (const source of sources) {
      allUsageLimitSources.push(source);
      const parsed = Date.parse(source.checkedAt);
      if (Number.isFinite(parsed) && parsed > latestQuotaSnapshotMs) {
        latestQuotaSnapshotMs = parsed;
      }
    }
  }
  const quotaNowMs = useQuotaNowMs({
    providers: allDirectProviders,
    usageLimitSources: allUsageLimitSources,
    fallbackNowMs: latestQuotaSnapshotMs,
  });

  let route: ResolveAgentRouteResult | null = null;
  if (draftThread && agentEntry && strategy !== null) {
    const logicalByEnv = new Map(
      logicalProjectEnvironments.map((option) => [option.environmentId, option]),
    );
    const routeEnvs: Record<string, AgentRouteEnvironmentState> = {};

    for (const candidateEnvId of candidateEnvIds) {
      const connectedEnv = environments.find((env) => env.environmentId === candidateEnvId);
      const peerEnv = peerCatalog.environments.find((env) => env.environmentId === candidateEnvId);
      // Direct main-chat sends can only retarget to environments with an active WebSocket session.
      const online = connectedEnv?.connection.phase === "connected";
      const matchedProject = logicalByEnv.get(candidateEnvId);
      const projectMatched = activeProject ? matchedProject !== undefined : undefined;
      const providers: Record<string, AgentRouteProviderState> = {};
      const isCurrentEnvironment = candidateEnvId === environmentId;
      const envSettings = connectedEnv?.serverConfig?.settings;
      const resolvedProject = envSettings
        ? resolveProjectSettings(envSettings, matchedProject?.projectId ?? null).settings
        : null;
      const disabledManagedSkillIdSet = new Set<string>(
        resolvedProject?.disabledManagedSkillIds ?? [],
      );
      const managedEntries = managedSkillEntriesMap.get(candidateEnvId) ?? [];
      const enabledManagedNames = managedEntries.flatMap((entry) =>
        disabledManagedSkillIdSet.has(entry.skillId) ? [] : entry.names,
      );

      const directProviders = providersByEnv.get(candidateEnvId);
      const usageLimitSources = connectedEnv?.serverConfig?.usageLimitSources ?? [];
      if (directProviders) {
        for (const provider of directProviders) {
          const settings = connectedEnv?.serverConfig?.settings;
          const enabled = settings
            ? resolveProjectProviderInstanceEnabled(
                settings,
                matchedProject?.projectId ?? null,
                provider.instanceId,
              )
            : provider.enabled;
          const ready =
            enabled &&
            provider.installed &&
            provider.status !== "error" &&
            provider.status !== "disabled" &&
            provider.auth.status !== "unauthenticated" &&
            provider.availability !== "unavailable";
          const quota = buildDirectProviderQuotaState({
            provider,
            usageLimitSources,
            nowMs: quotaNowMs,
          });
          // Only current-environment providers have full workspace/tag skill context; remote
          // direct environments defer required-skill checks to target launch.
          const providerSkills = isCurrentEnvironment
            ? [
                ...new Set([
                  ...(
                    provider.workspaceSnapshots?.find(
                      (snapshot) => snapshot.cwd === activeProject?.workspaceRoot,
                    )?.skills ?? provider.skills
                  )
                    .filter((skill) => skill.enabled !== false)
                    .map((skill) => skill.name),
                  ...enabledManagedNames,
                  ...(activeManagedSkillNames ?? []),
                ]),
              ]
            : undefined;
          providers[provider.instanceId] = {
            ready,
            models: provider.models.map((model) => model.slug),
            quotaStatus: quota.quotaStatus,
            ...(quota.modelQuotaStatuses ? { modelQuotaStatuses: quota.modelQuotaStatuses } : {}),
            ...(providerSkills !== undefined ? { availableSkills: providerSkills } : {}),
          };
        }
      } else if (peerEnv) {
        for (const provider of peerEnv.providers) {
          const modelQuotaStatuses: Record<string, PeerCatalogQuotaStatus> = {};
          for (const model of provider.models) {
            if (model.quotaStatus !== undefined) {
              modelQuotaStatuses[model.slug] = model.quotaStatus;
            }
          }
          providers[provider.providerInstanceId] = {
            ready: provider.canRunChildTask,
            models: provider.models.map((model) => model.slug),
            quotaStatus: provider.quotaStatus,
            ...(Object.keys(modelQuotaStatuses).length > 0 ? { modelQuotaStatuses } : {}),
          };
        }
      }

      const load = loadMap.get(candidateEnvId);
      // Remote direct and peer environments lack full target project/tag skill context, so
      // keep their availableSkills unknown and defer authoritative checks to target launch.
      const availableSkills =
        directProviders && isCurrentEnvironment
          ? [
              ...new Set([
                ...directProviders.flatMap((provider) =>
                  (
                    provider.workspaceSnapshots?.find(
                      (snapshot) => snapshot.cwd === activeProject?.workspaceRoot,
                    )?.skills ?? provider.skills
                  )
                    .filter((skill) => skill.enabled !== false)
                    .map((skill) => skill.name),
                ),
                ...enabledManagedNames,
                ...(activeManagedSkillNames ?? []),
              ]),
            ]
          : undefined;
      const availableMcpServers = resolvedProject
        ? Object.entries(resolvedProject.mcpServers)
            .filter(([, server]) => server.enabled)
            .map(([name]) => name)
        : peerEnv?.availableMcpServers;
      const projectDisabledSkills =
        resolvedProject && resolvedProject.disabledSkills.length > 0
          ? resolvedProject.disabledSkills
          : undefined;
      const disabledMcpList = resolvedProject
        ? Object.entries(resolvedProject.mcpServers)
            .filter(([, server]) => !server.enabled)
            .map(([name]) => name)
        : [];
      const projectDisabledMcpServers = disabledMcpList.length > 0 ? disabledMcpList : undefined;

      routeEnvs[candidateEnvId] = {
        online,
        ...(projectMatched !== undefined ? { projectMatched } : {}),
        ...(directProviders !== undefined || peerEnv !== undefined ? { providers } : {}),
        ...(load?.loadScore !== undefined ? { loadScore: load.loadScore } : {}),
        ...(load?.loadSampleAgeMs !== undefined ? { loadSampleAgeMs: load.loadSampleAgeMs } : {}),
        ...(availableSkills !== undefined ? { availableSkills } : {}),
        ...(availableMcpServers !== undefined ? { availableMcpServers } : {}),
        ...(projectDisabledSkills !== undefined ? { projectDisabledSkills } : {}),
        ...(projectDisabledMcpServers !== undefined ? { projectDisabledMcpServers } : {}),
      };
    }

    const lockToCurrentMachine =
      composerHasAttachments ||
      !crossMachineRoutingAllowed ||
      draftThread.environmentSelection === "manual";
    const workspaceMode =
      composerHasAttachments || !crossMachineRoutingAllowed
        ? "local"
        : resolveDraftAgentWorkspaceMode({
            isScratch: activeProjectIsScratch,
            envMode: draftThread.envMode,
            worktreePath: draftThread.worktreePath,
            startFromOrigin: draftThread.startFromOrigin,
          });

    route = resolveAgentRoute({
      candidates,
      strategy,
      environmentSelection: lockToCurrentMachine ? "manual" : "auto",
      lockedEnvironmentId: lockToCurrentMachine ? environmentId : undefined,
      workspaceMode,
      currentEnvironmentId: environmentId,
      environments: routeEnvs,
      skillsScope: agentEntry.agent.skills,
      mcpScope: agentEntry.agent.mcp,
      selectionCursor: hashDraftCursor(draftId),
      nowMs: quotaNowMs,
    });
  }

  const isOverridden = Boolean(draftThread?.agentModelOverride);
  const selectedCandidate = route?.selected ?? null;
  const resolvedModelSelection: ModelSelection | null = draftThread?.agentModelOverride
    ? draftThread.agentModelOverride
    : selectedCandidate
      ? {
          instanceId: selectedCandidate.instanceId,
          model: selectedCandidate.model,
          ...(selectedCandidate.options ? { options: selectedCandidate.options } : {}),
        }
      : null;

  let warningText: string | null = null;
  if (route?.selected && route.degradedWarnings.length > 0 && !isOverridden) {
    const missingNames = [
      ...new Set(
        route.degradedWarnings
          .filter(
            (warning) =>
              warning.candidate.environmentId === route.selected?.environmentId &&
              warning.candidate.instanceId === route.selected?.instanceId &&
              warning.candidate.model === route.selected?.model,
          )
          .flatMap((warning) => warning.missingOptional),
      ),
    ];
    if (missingNames.length > 0) {
      warningText = gt`Agent will run without optional tools: ${{ tools: missingNames.join(", ") }}`;
    }
  }

  let blockedText: string | null = null;
  if (draftThread?.agentRef && !agentEntry) {
    blockedText = gt`Selected agent could not be found. Choose another agent or clear it.`;
  } else if (agentEntry && !isOverridden && route && route.selected === null) {
    const reasons = new Set(route.excludedReasons.map((entry) => entry.reason));
    if (reasons.has("manual_lock")) {
      blockedText = gt`No agent model candidate is available on the locked machine.`;
    } else if (reasons.has("workspace_pinned")) {
      blockedText = gt`This workspace is pinned to the current machine, and no local agent candidate matches.`;
    } else if (reasons.has("missing_required_skills") || reasons.has("missing_required_mcp")) {
      blockedText = gt`No eligible machine has all required skills and MCP servers for this agent.`;
    } else {
      blockedText = gt`No eligible model candidate is currently available for this agent.`;
    }
  }

  const agentSnapshot =
    agentEntry !== null ? buildAgentSnapshotFromAgent(agentEntry.ref, agentEntry.agent) : null;

  return {
    selectedRef: draftThread?.agentRef ?? null,
    agentEntry,
    agentSnapshot,
    catalog,
    isVirtualPool: agentEntry?.agent.model.kind === "virtual",
    isOverridden,
    strategy,
    route,
    resolvedModelSelection,
    resolvedEnvironmentId: selectedCandidate?.environmentId ?? null,
    warningText,
    blockedText,
  };
}
