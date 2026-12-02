/* oxlint-disable t3code/no-untranslated-copy -- Preset labels are persisted in their canonical English form. */
import type { ModelCapabilities, ProviderOptionDescriptor } from "@t3tools/contracts";

const effort = (defaultId: string, includeMax = false) =>
  ["low", "medium", "high", "xhigh", ...(includeMax ? ["max"] : [])].map((id) => ({
    id,
    label: id,
    ...(id === defaultId ? { isDefault: true } : {}),
  }));

export function modelParameterPresets(driver: "codex" | "claudeAgent"): ProviderOptionDescriptor[] {
  return driver === "codex"
    ? [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: effort("medium"),
          currentValue: "medium",
        },
        {
          id: "serviceTier",
          label: "Speed",
          type: "select",
          options: [
            { id: "default", label: "Standard", isDefault: true },
            { id: "fast", label: "Fast" },
          ],
          currentValue: "default",
        },
      ]
    : [
        {
          id: "effort",
          label: "Reasoning",
          type: "select",
          options: effort("high", true),
          currentValue: "high",
        },
        { id: "fastMode", label: "Fast Mode", type: "boolean" },
        { id: "thinking", label: "Thinking intensity", type: "boolean" },
      ];
}

export function catalogModelCapabilities(
  capabilities: ModelCapabilities | null | undefined,
  driver: "codex" | "claudeAgent",
) {
  if (!capabilities?.optionDescriptors) return capabilities ?? null;
  return {
    ...capabilities,
    optionDescriptors: capabilities.optionDescriptors.flatMap((descriptor) => {
      if (driver === "claudeAgent" && descriptor.id === "contextWindow") return [];
      if (descriptor.type !== "select" || !descriptor.promptInjectedValues?.length)
        return [descriptor];
      const injected = new Set(descriptor.promptInjectedValues);
      const options = descriptor.options.filter((option) => !injected.has(option.id));
      if (!options.length) return [];
      const selected =
        options.find((option) => option.id === descriptor.currentValue) ??
        options.find((option) => option.isDefault);
      const { promptInjectedValues: _, currentValue: _current, ...rest } = descriptor;
      return [
        {
          ...rest,
          options: options.map((option) => ({ ...option, isDefault: option === selected })),
          ...(selected ? { currentValue: selected.id } : {}),
        },
      ];
    }),
  };
}
