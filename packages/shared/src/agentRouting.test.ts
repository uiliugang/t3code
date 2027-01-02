import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_LOAD_SAMPLE_MAX_AGE_MS,
  resolveAgentRoute,
  type ExecutionCandidate,
} from "./agentRouting.ts";

const mac = EnvironmentId.make("env-mac");
const gm3 = EnvironmentId.make("env-gm3");
const antigravity = ProviderInstanceId.make("antigravity");
const codex = ProviderInstanceId.make("codex");

const macNeon: ExecutionCandidate = {
  environmentId: mac,
  instanceId: antigravity,
  model: "gemini-4-neon",
  weight: 1,
};
const gm3Astra: ExecutionCandidate = {
  environmentId: gm3,
  instanceId: codex,
  model: "gpt-6.3-astra",
  weight: 1,
};

describe("resolveAgentRoute", () => {
  it("pins non-rebuildable workspaces and manual environment selections", () => {
    const envs = {
      [mac]: { online: true, providers: { [antigravity]: { ready: true } } },
      [gm3]: { online: true, providers: { [codex]: { ready: true } } },
    };

    const localPinned = resolveAgentRoute({
      candidates: [gm3Astra, macNeon],
      strategy: "failover",
      environmentSelection: "auto",
      workspaceMode: "local",
      currentEnvironmentId: mac,
      environments: envs,
    });
    expect(localPinned.selected).toEqual(macNeon);
    expect(localPinned.excludedReasons).toEqual([
      { candidate: gm3Astra, reason: "workspace_pinned" },
    ]);

    const manualLocked = resolveAgentRoute({
      candidates: [macNeon, gm3Astra],
      strategy: "failover",
      environmentSelection: "manual",
      lockedEnvironmentId: gm3,
      workspaceMode: "worktree_from_origin",
      currentEnvironmentId: mac,
      environments: {
        ...envs,
        [gm3]: { online: false },
      },
    });
    expect(manualLocked.selected).toBeNull();
    expect(manualLocked.excludedReasons).toEqual([
      { candidate: macNeon, reason: "manual_lock" },
      { candidate: gm3Astra, reason: "environment_offline" },
    ]);
  });

  it("filters required missing tools, warns on optional missing tools, and honors cooldown/quota", () => {
    const result = resolveAgentRoute({
      candidates: [macNeon, gm3Astra],
      strategy: "failover",
      environmentSelection: "auto",
      workspaceMode: "scratch",
      currentEnvironmentId: mac,
      nowMs: 1_000,
      skillsScope: { mode: "allowlist", include: ["core", "nice-to-have"], required: ["core"] },
      mcpScope: { mode: "allowlist", include: ["github"], required: ["github"] },
      environments: {
        [mac]: {
          online: true,
          providers: { [antigravity]: { ready: true, quotaStatus: "available" } },
          availableSkills: ["core"],
          availableMcpServers: ["github"],
          projectDisabledMcpServers: ["github"],
        },
        [gm3]: {
          online: true,
          providers: { [codex]: { ready: true, cooldownUntilMs: 500 } },
          availableSkills: ["core"],
          availableMcpServers: ["github"],
        },
      },
    });

    expect(result.selected).toEqual(gm3Astra);
    expect(result.excludedReasons).toEqual([
      { candidate: macNeon, reason: "missing_required_mcp", missing: ["github"] },
    ]);
    expect(result.degradedWarnings).toEqual([
      { candidate: gm3Astra, kind: "skills", missingOptional: ["nice-to-have"] },
    ]);

    const exhausted = resolveAgentRoute({
      candidates: [macNeon, gm3Astra],
      strategy: "failover",
      environmentSelection: "auto",
      workspaceMode: "scratch",
      currentEnvironmentId: mac,
      nowMs: 1_000,
      environments: {
        [mac]: {
          online: true,
          providers: { [antigravity]: { ready: true, quotaStatus: "exhausted" } },
        },
        [gm3]: { online: true, providers: { [codex]: { ready: true, cooldownUntilMs: 2_000 } } },
      },
    });
    expect(exhausted.selected).toBeNull();
    expect(exhausted.excludedReasons.map((entry) => entry.reason)).toEqual([
      "quota_exhausted",
      "cooldown",
    ]);
  });

  it("balances across same-machine models and cross-machine idle hosts without treating stale load as zero", () => {
    const macCodex: ExecutionCandidate = {
      environmentId: mac,
      instanceId: codex,
      model: "gpt-6.3-astra",
      weight: 2,
    };
    const sameMachinePicks = [0, 1, 2].map(
      (selectionCursor) =>
        resolveAgentRoute({
          candidates: [macCodex, macNeon],
          strategy: "balanced",
          environmentSelection: "auto",
          workspaceMode: "local",
          currentEnvironmentId: mac,
          selectionCursor,
          environments: {
            [mac]: {
              online: true,
              providers: { [codex]: { ready: true }, [antigravity]: { ready: true } },
            },
          },
        }).selected?.model,
    );
    expect(sameMachinePicks).toEqual(["gpt-6.3-astra", "gemini-4-neon", "gpt-6.3-astra"]);

    // Fresh idle Mac beats stale GM3 load (not treated as zero load), while stale GM3 still beats overloaded Mac.
    const freshVsStale = resolveAgentRoute({
      candidates: [gm3Astra, macNeon],
      strategy: "balanced",
      environmentSelection: "auto",
      workspaceMode: "worktree_from_origin",
      currentEnvironmentId: mac,
      selectionCursor: 0,
      environments: {
        [gm3]: {
          online: true,
          providers: { [codex]: { ready: true } },
          loadScore: 0,
          loadSampleAgeMs: DEFAULT_LOAD_SAMPLE_MAX_AGE_MS + 1,
        },
        [mac]: {
          online: true,
          providers: { [antigravity]: { ready: true } },
          loadScore: 0,
          loadSampleAgeMs: 1_000,
        },
      },
    });
    expect(freshVsStale.selected).toEqual(macNeon);
    expect(freshVsStale.fallbacks).toEqual([gm3Astra]);

    const overloadedVsStale = resolveAgentRoute({
      candidates: [macNeon, gm3Astra],
      strategy: "balanced",
      environmentSelection: "auto",
      workspaceMode: "worktree_from_origin",
      currentEnvironmentId: mac,
      selectionCursor: 0,
      environments: {
        [mac]: {
          online: true,
          providers: { [antigravity]: { ready: true } },
          loadScore: 0.95,
          loadSampleAgeMs: 1_000,
        },
        [gm3]: {
          online: true,
          providers: { [codex]: { ready: true } },
          loadScore: 0,
          loadSampleAgeMs: DEFAULT_LOAD_SAMPLE_MAX_AGE_MS + 1,
        },
      },
    });
    expect(overloadedVsStale.selected).toEqual(gm3Astra);
    expect(overloadedVsStale.fallbacks).toEqual([macNeon]);
  });

  it("enforces model-level quota exhaustion and provider-scoped skills per candidate", () => {
    const codexA: ExecutionCandidate = {
      environmentId: mac,
      instanceId: codex,
      model: "model-exhausted",
      weight: 1,
    };
    const codexB: ExecutionCandidate = {
      environmentId: mac,
      instanceId: codex,
      model: "model-ready",
      weight: 1,
    };
    const quotaRoute = resolveAgentRoute({
      candidates: [codexA, codexB],
      strategy: "failover",
      environmentSelection: "auto",
      workspaceMode: "local",
      currentEnvironmentId: mac,
      environments: {
        [mac]: {
          online: true,
          providers: {
            [codex]: {
              ready: true,
              models: ["model-exhausted", "model-ready"],
              quotaStatus: "available",
              modelQuotaStatuses: {
                "model-exhausted": "exhausted",
                "model-ready": "available",
              },
            },
          },
        },
      },
    });
    expect(quotaRoute.selected).toEqual(codexB);
    expect(quotaRoute.excludedReasons).toEqual([{ candidate: codexA, reason: "quota_exhausted" }]);

    const skillRoute = resolveAgentRoute({
      candidates: [codexB, macNeon],
      strategy: "failover",
      environmentSelection: "auto",
      workspaceMode: "local",
      currentEnvironmentId: mac,
      skillsScope: { mode: "allowlist", include: ["neon-only"], required: ["neon-only"] },
      environments: {
        [mac]: {
          online: true,
          availableSkills: ["neon-only"],
          providers: {
            [codex]: { ready: true, availableSkills: [] },
            [antigravity]: { ready: true, availableSkills: ["neon-only"] },
          },
        },
      },
    });
    expect(skillRoute.selected).toEqual(macNeon);
    expect(skillRoute.excludedReasons).toEqual([
      { candidate: codexB, reason: "missing_required_skills", missing: ["neon-only"] },
    ]);
  });
});
