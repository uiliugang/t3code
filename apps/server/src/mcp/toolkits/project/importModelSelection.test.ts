import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "@effect/vitest";

import {
  type ImportedModelSelection,
  resolveImportedModelSelection,
} from "./importModelSelection.ts";

const projectId = ProjectId.make("project:destination");
const now = Date.parse("2026-12-05T10:00:00.000Z");

const model = (
  slug: string,
  isDefault = false,
  capabilities: ServerProviderModel["capabilities"] = null,
): ServerProviderModel => ({
  slug,
  name: slug,
  isCustom: false,
  capabilities,
  ...(isDefault ? { isDefault: true } : {}),
});

const selectDescriptor = (id: string): ProviderOptionDescriptor => ({
  id,
  label: id,
  type: "select",
  options: [
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
  ],
});

function provider(overrides: {
  readonly instanceId: string;
  readonly driver: string;
  readonly models?: ReadonlyArray<ServerProviderModel>;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly authStatus?: "authenticated" | "unauthenticated";
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(overrides.instanceId),
    driver: ProviderDriverKind.make(overrides.driver),
    enabled: overrides.enabled ?? true,
    installed: overrides.installed ?? true,
    version: null,
    status: "ready",
    auth: { status: overrides.authStatus ?? "authenticated" },
    checkedAt: "2026-12-05T09:00:00.000Z",
    models: overrides.models ?? [],
    slashCommands: [],
    skills: [],
  };
}

const projectSettingsWith = (overrides: Partial<ServerSettings>) =>
  resolveProjectSettings({ ...DEFAULT_SERVER_SETTINGS, ...overrides }, projectId, null);

const selection = (
  instanceId: string,
  model: string,
  extra: Record<string, unknown> = {},
): ImportedModelSelection =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    model,
    ...extra,
  }) as ImportedModelSelection;

describe("resolveImportedModelSelection", () => {
  it("keeps the requested selection when the same instance offers the model", () => {
    const requested = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus",
    };
    const resolved = resolveImportedModelSelection({
      requested,
      providers: [
        provider({
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          models: [model("claude-opus", true)],
        }),
      ],
      projectId,
      now,
    });

    expect(resolved.remapped).toBe(false);
    expect(resolved.modelSelection).toBe(requested);
  });

  it("maps a custom source instance onto the same driver and model on this machine", () => {
    const resolved = resolveImportedModelSelection({
      requested: selection("source-byok-uuid", "claude-opus", {
        provider: "claudeAgent",
        options: [{ id: "thinking", value: "high" }],
      }),
      providers: [
        provider({
          instanceId: "destination-byok-uuid",
          driver: "claudeAgent",
          models: [
            model("claude-sonnet"),
            model("claude-opus", true, { optionDescriptors: [selectDescriptor("thinking")] }),
          ],
        }),
      ],
      projectId,
      now,
    });

    expect(resolved.remapped).toBe(true);
    expect(resolved.modelSelection.instanceId).toBe("destination-byok-uuid");
    expect(resolved.modelSelection.model).toBe("claude-opus");
    expect(resolved.modelSelection.options).toEqual([{ id: "thinking", value: "high" }]);
  });

  it("drops options the destination instance does not declare when remapping", () => {
    const resolved = resolveImportedModelSelection({
      requested: selection("source-byok-uuid", "claude-opus", {
        provider: "claudeAgent",
        options: [
          { id: "thinking", value: "high" },
          { id: "source-only", value: "on" },
        ],
      }),
      providers: [
        provider({
          instanceId: "destination-byok-uuid",
          driver: "claudeAgent",
          models: [
            model("claude-opus", true, { optionDescriptors: [selectDescriptor("thinking")] }),
          ],
        }),
      ],
      projectId,
      now,
    });

    expect(resolved.remapped).toBe(true);
    expect(resolved.modelSelection.options).toEqual([{ id: "thinking", value: "high" }]);
  });

  it("omits options when the destination instance declares no descriptors", () => {
    const resolved = resolveImportedModelSelection({
      requested: selection("source-byok-uuid", "claude-opus", {
        provider: "claudeAgent",
        options: [{ id: "thinking", value: "high" }],
      }),
      providers: [
        provider({
          instanceId: "destination-byok-uuid",
          driver: "claudeAgent",
          models: [model("claude-opus", true)],
        }),
      ],
      projectId,
      now,
    });

    expect(resolved.remapped).toBe(true);
    expect(resolved.modelSelection.options).toBeUndefined();
  });

  it("does not carry a source-only virtualModelId onto the mapped instance", () => {
    const resolved = resolveImportedModelSelection({
      requested: selection("source-byok-uuid", "claude-opus", {
        provider: "claudeAgent",
        virtualModelId: "shared-fast",
      }),
      providers: [
        provider({
          instanceId: "destination-byok-uuid",
          driver: "claudeAgent",
          models: [model("claude-opus", true)],
        }),
      ],
      projectId,
      now,
    });

    expect(resolved.modelSelection).toEqual({
      instanceId: "destination-byok-uuid",
      model: "claude-opus",
    });
    expect("virtualModelId" in resolved.modelSelection).toBe(false);
  });

  it("falls back to the same instance's default model when the model is gone", () => {
    const resolved = resolveImportedModelSelection({
      requested: selection("claudeAgent", "retired-model", {
        options: [{ model: "retired-model", optionId: "thinking", valueId: "high" }],
      }),
      providers: [
        provider({
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          models: [model("claude-sonnet"), model("claude-opus", true)],
        }),
      ],
      projectId,
      now,
    });

    expect(resolved.remapped).toBe(true);
    expect(resolved.modelSelection).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus",
    });
    // A different model cannot inherit the old model's options.
    expect(resolved.modelSelection.options).toBeUndefined();
  });

  it("falls back to another instance of the same driver and its default model", () => {
    const resolved = resolveImportedModelSelection({
      requested: selection("source-byok-uuid", "retired-model", { provider: "codex" }),
      providers: [
        provider({
          instanceId: "codex-work",
          driver: "codex",
          models: [model("gpt-6.1-sol", true), model("gpt-6.1-luna")],
        }),
      ],
      projectId,
      now,
    });

    expect(resolved.remapped).toBe(true);
    expect(resolved.modelSelection).toEqual({
      instanceId: "codex-work",
      model: "gpt-6.1-sol",
    });
  });

  it("falls back to the destination project's default model", () => {
    const projectSettings = projectSettingsWith({
      defaultModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-project-default",
      },
    });
    const resolved = resolveImportedModelSelection({
      requested: selection("missing-instance", "missing-model"),
      providers: [
        provider({
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          // The provider's own default differs, so only the project default explains the result.
          models: [model("claude-opus", true), model("claude-project-default")],
        }),
      ],
      projectSettings,
      projectId,
      now,
    });

    expect(resolved.remapped).toBe(true);
    expect(resolved.modelSelection).toEqual({
      instanceId: "claudeAgent",
      model: "claude-project-default",
    });
  });

  it("falls back to any usable provider's default model", () => {
    const resolved = resolveImportedModelSelection({
      requested: selection("missing-instance", "missing-model", { provider: "gemini" }),
      providers: [
        provider({
          instanceId: "codex",
          driver: "codex",
          models: [model("gpt-6.1-sol", true)],
        }),
      ],
      projectId,
      now,
    });

    expect(resolved.remapped).toBe(true);
    expect(resolved.modelSelection).toEqual({ instanceId: "codex", model: "gpt-6.1-sol" });
  });

  it("leaves the selection alone when the destination reports no providers", () => {
    const requested = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus",
    };
    const resolved = resolveImportedModelSelection({
      requested,
      providers: [],
      projectId,
      now,
    });

    expect(resolved).toEqual({ modelSelection: requested, remapped: false });
  });

  it("leaves the selection alone when no provider on this machine is usable", () => {
    const requested = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus",
    };
    const resolved = resolveImportedModelSelection({
      requested,
      providers: [
        provider({
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          models: [model("claude-opus", true)],
          authStatus: "unauthenticated",
        }),
        provider({
          instanceId: "codex",
          driver: "codex",
          models: [model("gpt-6.1-sol", true)],
          installed: false,
        }),
      ],
      projectId,
      now,
    });

    expect(resolved).toEqual({ modelSelection: requested, remapped: false });
  });

  it("skips a provider the project turns off", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [ProviderInstanceId.make("claudeAgent-work")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
        },
      },
    };
    const projectSettings = resolveProjectSettings(settings, projectId, null);
    const resolved = resolveImportedModelSelection({
      requested: selection("missing-instance", "missing-model"),
      providers: [
        provider({
          instanceId: "claudeAgent-work",
          driver: "claudeAgent",
          models: [model("claude-opus", true)],
        }),
      ],
      settings,
      projectSettings,
      projectId,
      now,
    });

    // The only provider is disabled here, so the selection passes through unchanged.
    expect(resolved.remapped).toBe(false);
    expect(resolved.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("missing-instance"),
      model: "missing-model",
    });
  });

  it("infers the source driver from a <driver>_<id> instance prefix when the model differs", () => {
    const resolved = resolveImportedModelSelection({
      requested: selection("codex_source_uuid", "gpt-source-only"),
      providers: [
        provider({
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          models: [model("claude-opus", true)],
        }),
        provider({
          instanceId: "codex_target_api",
          driver: "codex",
          models: [model("gpt-target-default", true)],
        }),
      ],
      projectId,
      now,
    });

    expect(resolved).toEqual({
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex_target_api"),
        model: "gpt-target-default",
      },
      remapped: true,
    });
  });
});
