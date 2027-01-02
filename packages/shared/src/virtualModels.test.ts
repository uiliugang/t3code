import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS,
  EnvironmentId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  bindingProviders,
  migrateVirtualModels,
  resolveVirtualModel,
  resolveVirtualModelTarget,
  virtualModelReference,
  virtualModelFitsRole,
  virtualModelTargets,
} from "./virtualModels.ts";

describe("virtual model settings", () => {
  const text = {
    instanceId: ProviderInstanceId.make("custom"),
    model: "custom-model",
    options: [{ id: "tier", value: "fast" }],
  };
  it("seeds from current settings once, retaining options, inheritance, and no fallback", () => {
    const next = migrateVirtualModels({
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: text,
      fallbackModelSelection: null,
    });
    expect(next.textGenerationModelSelection).toEqual(
      virtualModelReference("textGenerationModelSelection"),
    );
    expect(next.fallbackModelSelection).toBeNull();
    expect(resolveVirtualModel(next, next.speechPostProcessingModelSelection)).toEqual(text);
    const direct = { ...next, textGenerationModelSelection: { ...text, model: "another" } };
    expect(migrateVirtualModels(direct)).toBe(direct);
    expect(resolveVirtualModel(direct, direct.speechPostProcessingModelSelection)).toBe(
      direct.textGenerationModelSelection,
    );
  });
  it("keeps missing and cyclic references unresolved and reuses the original reference after binding", () => {
    const next = migrateVirtualModels(DEFAULT_SERVER_SETTINGS);
    const ref = virtualModelReference("team");
    expect(resolveVirtualModel(next, ref)).toEqual(ref);
    expect(
      resolveVirtualModel(
        {
          ...next,
          textGenerationModelSelection: ref,
          virtualModels: { team: { binding: "textGenerationModelSelection" } },
        },
        ref,
      ),
    ).toEqual(ref);
    expect(
      resolveVirtualModel({ ...next, virtualModels: { team: { binding: text } } }, ref),
    ).toEqual(text);
  });
  it("checks the destination binding for each role while allowing an unbound reference", () => {
    const role = "defaultModelSelection";
    const base = migrateVirtualModels(DEFAULT_SERVER_SETTINGS);
    const team = { binding: { ...text, instanceId: ProviderInstanceId.make("codex") } };
    const settings = { ...base, virtualModels: { team } };
    expect(virtualModelFitsRole(settings, "team", role)).toBe(true);
    expect(
      virtualModelFitsRole(
        {
          ...settings,
          textGenerators: {
            [team.binding.instanceId]: {
              kind: "openaiCompatible",
              apiKey: "",
              enabled: true,
              baseUrl: "https://example.test",
            },
          },
        },
        "team",
        role,
      ),
    ).toBe(false);
    expect(
      virtualModelFitsRole(
        { ...settings, virtualModels: { team: { binding: null } } },
        "team",
        role,
      ),
    ).toBe(true);
    expect(
      virtualModelFitsRole(
        { ...settings, virtualModels: { team: { binding: "textGenerationModelSelection" } } },
        "team",
        "textGenerationModelSelection",
      ),
    ).toBe(false);
  });

  it("resolves fallback binding and cooldown through inherited virtual models and collects fallback providers", () => {
    const fallback = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4-mini" };
    const base = migrateVirtualModels({
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: text,
    });
    const configured = {
      ...base,
      virtualModels: {
        ...base.virtualModels,
        textGenerationModelSelection: {
          binding: text,
          fallbackBinding: fallback,
          errorCooldownSeconds: 45,
        },
      },
    };
    expect(
      resolveVirtualModelTarget(
        configured,
        virtualModelReference("sourceControlWriterModelSelection"),
      ),
    ).toEqual({
      selection: text,
      virtualModelId: "textGenerationModelSelection",
      fallbackBinding: fallback,
      errorCooldownSeconds: 45,
    });
    expect(
      resolveVirtualModelTarget(base, virtualModelReference("textGenerationModelSelection")),
    ).toEqual({
      selection: text,
      virtualModelId: "textGenerationModelSelection",
      fallbackBinding: null,
      errorCooldownSeconds: DEFAULT_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS,
    });
    expect(bindingProviders(configured.virtualModels)).toContain(fallback.instanceId);
  });

  it("expands legacy and multi-target virtual models and never resolves remote-only targets locally", () => {
    const owner = EnvironmentId.make("env-mac");
    const remote = EnvironmentId.make("env-gm3");
    const legacy = {
      binding: text,
      fallbackBinding: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4-mini" },
    };
    expect(virtualModelTargets(legacy, owner)).toEqual([
      {
        environmentId: owner,
        instanceId: text.instanceId,
        model: text.model,
        options: text.options,
        weight: 1,
      },
      {
        environmentId: owner,
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4-mini",
        weight: 1,
      },
    ]);

    const pooled = {
      binding: null,
      strategy: "balanced" as const,
      targets: [
        {
          environmentId: remote,
          instanceId: ProviderInstanceId.make("codex"),
          model: "astra",
          weight: 2,
        },
        { instanceId: ProviderInstanceId.make("antigravity"), model: "neon" },
      ],
    };
    expect(virtualModelTargets(pooled, owner)).toEqual([
      {
        environmentId: remote,
        instanceId: ProviderInstanceId.make("codex"),
        model: "astra",
        weight: 2,
      },
      {
        environmentId: owner,
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "neon",
        weight: 1,
      },
    ]);

    const ref = virtualModelReference("remote-only");
    const remoteOnlySettings = {
      ...DEFAULT_SERVER_SETTINGS,
      virtualModels: {
        "remote-only": {
          binding: text,
          targets: [
            { environmentId: remote, instanceId: ProviderInstanceId.make("codex"), model: "astra" },
          ],
        },
      },
    };
    expect(resolveVirtualModel(remoteOnlySettings, ref, owner)).toEqual(ref);
    expect(resolveVirtualModelTarget(remoteOnlySettings, ref, owner)).toEqual({
      selection: ref,
      virtualModelId: "remote-only",
      fallbackBinding: null,
      errorCooldownSeconds: 0,
    });
    expect(resolveVirtualModel(remoteOnlySettings, ref, remote)).toEqual(text);

    // bindingProviders collects secondary local pool targets (but omits remote targets)
    const secondary = ProviderInstanceId.make("antigravity_secondary");
    const remoteInst = ProviderInstanceId.make("codex_remote");
    const poolWithSecondary = {
      "multi-provider-pool": {
        binding: text,
        strategy: "balanced" as const,
        targets: [
          { instanceId: text.instanceId, model: text.model },
          { instanceId: secondary, model: "gemini-4-neon" },
          { environmentId: remote, instanceId: remoteInst, model: "gpt-6.3-astra" },
        ],
      },
    };
    const collected = bindingProviders(poolWithSecondary);
    expect(collected).toContain(text.instanceId);
    expect(collected).toContain(secondary);
    expect(collected).not.toContain(remoteInst);

    // Explicit empty targets pool stays unresolved even if a stale binding is present
    const emptyPoolRef = virtualModelReference("empty-pool");
    const emptyPoolSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      virtualModels: {
        "empty-pool": {
          binding: text,
          targets: [],
        },
      },
    };
    expect(resolveVirtualModel(emptyPoolSettings, emptyPoolRef, owner)).toEqual(emptyPoolRef);
  });
});
