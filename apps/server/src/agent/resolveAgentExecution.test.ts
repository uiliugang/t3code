import {
  type Agent,
  AgentId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  type PeerModelCatalogEntry,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  SkillId,
  type SkillSyncedState,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildAgentRouteEnvironments,
  collectLocalAgentCapabilities,
  resolveAgentDefinition,
  routeResolvedAgent,
} from "./resolveAgentExecution.ts";

const envLocal = EnvironmentId.make("env-local");
const envRemote = EnvironmentId.make("env-remote");
const codex = ProviderInstanceId.make("codex");
const antigravity = ProviderInstanceId.make("antigravity");

const localAgent: Agent = {
  id: AgentId.make("agent-review"),
  name: "Code Reviewer",
  instructions: "Check invariants first.",
  model: { kind: "virtual", virtualModelId: "review-pool" },
  skills: { mode: "allowlist", include: ["review-skill"], required: ["review-skill"] },
};

const baseSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  agents: {
    [localAgent.id]: localAgent,
  },
  virtualModels: {
    "review-pool": {
      binding: null,
      strategy: "balanced" as const,
      targets: [
        { environmentId: envLocal, instanceId: codex, model: "gpt-6.3-astra", weight: 1 },
        {
          environmentId: envRemote,
          instanceId: antigravity,
          model: "gemini-4-neon",
          weight: 2,
        },
      ],
    },
  },
};

const localProvider = {
  instanceId: codex,
  enabled: true,
  status: "ready",
  models: [{ slug: "gpt-6.3-astra" }],
} as unknown as ServerProvider;

const remoteCatalog = (overrides: Partial<PeerModelCatalogEntry> = {}): PeerModelCatalogEntry => ({
  environmentId: envRemote,
  label: "Remote Mac",
  access: "full-access",
  status: "reachable",
  providers: [
    {
      providerInstanceId: antigravity,
      driverKind: "antigravity" as never,
      displayName: "Antigravity",
      models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", quotaStatus: "available" }],
      canRunChildTask: true,
      quotaStatus: "available",
      unavailableReasons: [],
    },
  ],
  availableSkills: ["review-skill"],
  availableMcpServers: ["github"],
  fetchedAt: "2027-01-02T00:00:00.000Z" as never,
  ...overrides,
});

describe("resolveAgentExecution", () => {
  it("resolves local agent definitions and freezes snapshot revision", () => {
    const resolved = resolveAgentDefinition({
      ref: { ownerEnvironmentId: envLocal, agentId: localAgent.id },
      localEnvironmentId: envLocal,
      localSettings: baseSettings,
      peerCatalogs: [],
    });
    expect(resolved).not.toBeNull();
    expect(resolved?.snapshot.name).toBe("Code Reviewer");
    expect(resolved?.snapshot.virtualModelId).toBe("review-pool");
    expect(resolved?.strategy).toBe("balanced");
    expect(resolved?.candidates).toHaveLength(2);
  });

  it("pins shared local workspace to local machine and allows cross-machine routing on worktree_from_origin", () => {
    const resolved = resolveAgentDefinition({
      ref: { ownerEnvironmentId: envLocal, agentId: localAgent.id },
      localEnvironmentId: envLocal,
      localSettings: baseSettings,
      peerCatalogs: [remoteCatalog()],
    })!;
    const environments = buildAgentRouteEnvironments({
      localEnvironmentId: envLocal,
      localProviders: [localProvider],
      localAvailableSkills: ["review-skill"],
      peerCatalogs: [remoteCatalog()],
      matchingRepoEnvironmentIds: new Set([envRemote]),
    });

    const localRoute = routeResolvedAgent({
      resolved,
      localEnvironmentId: envLocal,
      workspaceMode: "local",
      environments,
    });
    expect(localRoute.selected?.environmentId).toBe(envLocal);
    expect(
      localRoute.excludedReasons.some(
        (entry) =>
          entry.candidate.environmentId === envRemote && entry.reason === "workspace_pinned",
      ),
    ).toBe(true);

    const worktreeRoute = routeResolvedAgent({
      resolved,
      localEnvironmentId: envLocal,
      workspaceMode: "worktree_from_origin",
      environments,
      selectionCursor: 0,
    });
    expect(worktreeRoute.selected?.environmentId).toBe(envRemote);
    expect(worktreeRoute.fallbacks.map((candidate) => candidate.environmentId)).toEqual([envLocal]);
  });

  it("eliminates candidates missing required skills", () => {
    const resolved = resolveAgentDefinition({
      ref: { ownerEnvironmentId: envLocal, agentId: localAgent.id },
      localEnvironmentId: envLocal,
      localSettings: baseSettings,
      peerCatalogs: [remoteCatalog({ availableSkills: [] })],
    })!;
    const environments = buildAgentRouteEnvironments({
      localEnvironmentId: envLocal,
      localProviders: [localProvider],
      localAvailableSkills: ["review-skill"],
      peerCatalogs: [remoteCatalog({ availableSkills: [] })],
      matchingRepoEnvironmentIds: new Set([envRemote]),
    });
    const route = routeResolvedAgent({
      resolved,
      localEnvironmentId: envLocal,
      workspaceMode: "worktree_from_origin",
      environments,
    });
    expect(route.selected?.environmentId).toBe(envLocal);
    expect(
      route.excludedReasons.some(
        (entry) =>
          entry.candidate.environmentId === envRemote && entry.reason === "missing_required_skills",
      ),
    ).toBe(true);
  });

  it("resolves agent definitions and virtualModels owned by a linked peer catalog", () => {
    const peerAgent: Agent = {
      id: AgentId.make("peer-agent"),
      name: "Peer Coder",
      model: { kind: "virtual", virtualModelId: "peer-pool" },
    };
    const resolved = resolveAgentDefinition({
      ref: { ownerEnvironmentId: envRemote, agentId: peerAgent.id },
      localEnvironmentId: envLocal,
      localSettings: DEFAULT_SERVER_SETTINGS,
      peerCatalogs: [
        remoteCatalog({
          agents: [peerAgent],
          virtualModels: {
            "peer-pool": {
              binding: null,
              strategy: "failover",
              targets: [{ instanceId: antigravity, model: "gemini-4-neon" }],
            },
          },
        }),
      ],
    });
    expect(resolved?.snapshot.name).toBe("Peer Coder");
    expect(resolved?.candidates).toEqual([
      {
        environmentId: envRemote,
        instanceId: antigravity,
        model: "gemini-4-neon",
        weight: 1,
      },
    ]);
  });

  it("collects only installed non-disabled managed skills and project-resolved MCP servers", () => {
    const projectId = ProjectId.make("project-cap");
    const nowIso = IsoDateTime.make("2027-01-02T00:00:00.000Z");
    const clock = { physicalMs: 1_700_000_000_000, logical: 0, environmentId: envLocal };
    const makeDef = (id: string, name: string, deletedAt: IsoDateTime | null = null) => ({
      id: SkillId.make(id),
      createdAt: nowIso,
      createdByEnvironmentId: envLocal,
      meta: {
        value: {
          name,
          description: name,
          source: {
            kind: "local" as const,
            sourceId: "local",
            locator: "/tmp",
            requestedSkill: name,
          },
          policy: "manual" as const,
        },
        clock,
      },
      desiredRelease: {
        value: { digest: "d1", changeKind: "manual" as const, updatedByEnvironmentId: envLocal },
        clock,
      },
      propagation: { value: { mode: "local-only" as const, originEnvironmentId: envLocal }, clock },
      scope: {
        value: { environments: { mode: "all" as const }, tags: { mode: "all" as const } },
        clock,
      },
      deleted: { value: deletedAt, clock },
    });
    const makeInst = (id: string, installedDigest: string | null, env = envLocal) => ({
      skillId: SkillId.make(id),
      environmentId: env,
      installedDigest,
      actualDigest: installedDigest,
      availableUpstreamDigest: null,
      status: installedDigest === null ? ("metadata-only" as const) : ("installed" as const),
      failureReason: null,
      failureDetail: null,
      localVersions: installedDigest === null ? [] : [installedDigest],
      cliExports: [],
      lastSyncedAt: nowIso,
    });
    const makeRelease = (id: string, digest: string, declaredName: string) => ({
      skillId: SkillId.make(id),
      digest,
      createdAt: nowIso,
      declaredName,
      description: declaredName,
      capabilities: {
        hasScripts: false,
        hasReferences: false,
        hasHooks: false,
        disableModelInvocation: false,
        userInvocable: true,
        nativeFeaturesRequired: [],
      },
      fileCount: 1,
      totalBytes: 10,
    });
    const syncedState: SkillSyncedState = {
      environmentId: envLocal,
      definitions: [
        makeDef("skill-installed", "Installed Skill"),
        makeDef("skill-uninstalled", "Uninstalled Skill"),
        makeDef("skill-deleted", "Deleted Skill", nowIso),
        makeDef("skill-disabled-id", "Disabled By Id"),
        makeDef("skill-disabled-name", "Disabled By Name"),
      ],
      installations: [
        makeInst("skill-installed", "d2"),
        makeInst("skill-uninstalled", null),
        makeInst("skill-deleted", "d1"),
        makeInst("skill-disabled-id", "d1"),
        makeInst("skill-disabled-name", "d1"),
        makeInst("skill-remote-only", "d1", envRemote),
      ],
      releases: [
        makeRelease("skill-installed", "d1", "stale-declared"),
        makeRelease("skill-installed", "d2", "active-declared"),
        makeRelease("skill-disabled-id", "d1", "disabled-id-declared"),
        makeRelease("skill-disabled-name", "d1", "blocked-by-project"),
      ],
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      meituanIntegrationEnabled: true,
      disabledSkills: ["env-off-skill"],
      disabledManagedSkillIds: [SkillId.make("skill-disabled-id")],
      mcpServers: {
        globalOn: {
          enabled: true,
          transport: { type: "http" as const, url: "https://on.example/mcp", headers: [] },
        },
        globalOff: {
          enabled: false,
          transport: { type: "http" as const, url: "https://off.example/mcp", headers: [] },
        },
        projectDisabled: {
          enabled: true,
          transport: { type: "http" as const, url: "https://pd.example/mcp", headers: [] },
        },
      },
      projectSettingsOverrides: {
        [projectId]: {
          disabledSkills: { "blocked-by-project": true },
          mcpServers: {
            projectDisabled: { enabled: false },
            globalOff: { enabled: true },
            projectOnly: {
              enabled: true,
              transport: { type: "stdio" as const, command: "proj-mcp", args: [], env: [] },
            },
          },
        },
      },
    };
    const capabilities = collectLocalAgentCapabilities({
      localEnvironmentId: envLocal,
      settings,
      projectId,
      providers: [
        {
          instanceId: codex,
          enabled: true,
          status: "ready",
          models: [],
          skills: [
            { name: "env-off-skill", path: "/skills/env-off", enabled: true },
            { name: "provider-skill", path: "/skills/provider", enabled: true },
          ],
        } as unknown as ServerProvider,
      ],
      syncedState,
      selfInvocation: { command: "/usr/bin/t3", entrypoint: "/app/bin.mjs" },
    });

    expect(capabilities.availableMcpServers).toEqual([
      "globalOff",
      "globalOn",
      "mt-sso-mcp",
      "projectOnly",
    ]);
    expect(capabilities.projectDisabledMcpServers).toEqual(["projectDisabled"]);
    expect(capabilities.availableSkills).toEqual([
      "Installed Skill",
      "active-declared",
      "provider-skill",
      "skill-installed",
    ]);
    expect(capabilities.projectDisabledSkills).toEqual(["blocked-by-project", "env-off-skill"]);
  });

  it("marks local provider unavailable when project-disabled or quota-exhausted so route fails over", () => {
    const projectId = ProjectId.make("project-provider-off");
    const resolved = resolveAgentDefinition({
      ref: { ownerEnvironmentId: envLocal, agentId: localAgent.id },
      localEnvironmentId: envLocal,
      localSettings: baseSettings,
      peerCatalogs: [remoteCatalog()],
    })!;
    const settingsWithProjectDisable: ServerSettings = {
      ...baseSettings,
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: {
            [codex]: { enabled: false },
          },
        },
      },
    };
    const disabledEnvs = buildAgentRouteEnvironments({
      localEnvironmentId: envLocal,
      localProviders: [localProvider],
      localSettings: settingsWithProjectDisable,
      localProjectId: projectId,
      localAvailableSkills: ["review-skill"],
      peerCatalogs: [remoteCatalog()],
      matchingRepoEnvironmentIds: new Set([envRemote]),
    });
    const disabledRoute = routeResolvedAgent({
      resolved,
      localEnvironmentId: envLocal,
      workspaceMode: "worktree_from_origin",
      environments: disabledEnvs,
    });
    expect(disabledRoute.selected?.environmentId).toBe(envRemote);
    expect(
      disabledRoute.excludedReasons.some(
        (entry) =>
          entry.candidate.environmentId === envLocal && entry.reason === "provider_unavailable",
      ),
    ).toBe(true);

    const exhaustedProvider = {
      ...localProvider,
      usageLimits: {
        status: "available",
        fetchedAt: "2027-01-02T00:00:00.000Z",
        windows: [
          {
            id: "primary",
            label: "5h",
            usedPercent: 100,
            resetsAt: "2027-01-02T05:00:00.000Z",
          },
        ],
      },
    } as unknown as ServerProvider;
    const quotaEnvs = buildAgentRouteEnvironments({
      localEnvironmentId: envLocal,
      localProviders: [exhaustedProvider],
      localSettings: baseSettings,
      localProjectId: projectId,
      localUsageLimitSources: [],
      nowMs: Date.parse("2027-01-02T01:00:00.000Z"),
      localAvailableSkills: ["review-skill"],
      peerCatalogs: [remoteCatalog()],
      matchingRepoEnvironmentIds: new Set([envRemote]),
    });
    const quotaRoute = routeResolvedAgent({
      resolved,
      localEnvironmentId: envLocal,
      workspaceMode: "worktree_from_origin",
      environments: quotaEnvs,
    });
    expect(quotaRoute.selected?.environmentId).toBe(envRemote);
    expect(
      quotaRoute.excludedReasons.some(
        (entry) => entry.candidate.environmentId === envLocal && entry.reason === "quota_exhausted",
      ),
    ).toBe(true);
  });
});
