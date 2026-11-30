import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildTraitsTriggerDisplay, getDescriptorStringValue } from "./modelTraits.ts";

describe("buildTraitsTriggerDisplay", () => {
  it.each([
    { id: "default", label: "标准", speed: null },
    { id: "fast", label: "快速", speed: "Fast" },
    { id: "priority", label: "快速", speed: "Fast" },
    { id: "ultrafast", label: "极速", speed: "Ultrafast" },
    { id: "flex", label: "Fast", speed: null },
  ])("recognizes the service tier by ID: $id", ({ id, label, speed: speedLabel }) => {
    expect(
      buildTraitsTriggerDisplay({
        descriptors: [
          {
            id: "serviceTier",
            label: "Service Tier",
            type: "select",
            currentValue: id,
            options: [
              { id, label },
              ...(id === "priority" ? [] : [{ id: "priority", label: "优先" }]),
            ],
          },
        ],
        primarySelectDescriptorId: null,
        ultrathinkPromptControlled: false,
      }),
    ).toMatchObject({ label, speedLabel });
  });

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
