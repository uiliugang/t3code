import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildTraitsTriggerDisplay, getDescriptorStringValue } from "./modelTraits.ts";

describe("buildTraitsTriggerDisplay", () => {
  it.each([
    { id: "thinking", label: "Thinking", expected: "Thinking intensity" },
    { id: "thinking", label: "思考中", expected: "Thinking intensity" },
    { id: "thinking", label: "Thinking intensity", expected: "Thinking intensity" },
    { id: "thinking", label: "思考强度", expected: "Thinking intensity" },
    { id: "thinking", label: "Custom thinking", expected: "Custom thinking" },
    { id: "custom", label: "Thinking", expected: "Thinking" },
  ])("localizes only default thinking option labels: $id $label", ({ id, label, expected }) => {
    expect(
      buildTraitsTriggerDisplay({
        descriptors: [{ id, label, type: "boolean", currentValue: true }],
        primarySelectDescriptorId: null,
        ultrathinkPromptControlled: false,
      }).label,
    ).toBe(`${expected} On`);
  });

  it.each([
    { currentValue: undefined, defaultValue: undefined, value: null, label: "Thinking intensity" },
    { currentValue: undefined, defaultValue: "high", value: "high", label: "High" },
    { currentValue: "low", defaultValue: undefined, value: "low", label: "Low" },
    { currentValue: "max", defaultValue: "high", value: "max", label: "Max" },
    { id: "effort", currentValue: undefined, defaultValue: undefined, value: null, label: "" },
  ])("labels Pi thinking without inventing a selection: $label ($value)", (input) => {
    const descriptor: Extract<ProviderOptionDescriptor, { type: "select" }> = {
      id: input.id ?? "thinking",
      label: "Thinking",
      type: "select",
      options: ["low", "high", "max"].map((id) => ({
        id,
        label: id[0]!.toUpperCase() + id.slice(1),
        ...(id === input.defaultValue ? { isDefault: true } : {}),
      })),
      ...(input.currentValue ? { currentValue: input.currentValue } : {}),
    };

    expect(
      buildTraitsTriggerDisplay({
        descriptors: [descriptor],
        primarySelectDescriptorId: descriptor.id,
        ultrathinkPromptControlled: false,
      }).label,
    ).toBe(input.label);
    expect(getDescriptorStringValue(descriptor)).toBe(input.value);
  });
});
