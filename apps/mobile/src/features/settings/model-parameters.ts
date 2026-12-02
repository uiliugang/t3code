import { msg } from "gt-react-native";
import { m } from "../../i18n/messages";
import type { ProviderOptionDescriptor } from "@t3tools/contracts";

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
          label: m(msg("Reasoning")),
          type: "select",
          options: effort("medium"),
          currentValue: "medium",
        },
        {
          id: "serviceTier",
          label: m(msg("Speed")),
          type: "select",
          options: [
            { id: "default", label: m(msg("Standard")), isDefault: true },
            { id: "fast", label: m(msg("Fast")) },
          ],
          currentValue: "default",
        },
      ]
    : [
        {
          id: "effort",
          label: m(msg("Reasoning")),
          type: "select",
          options: effort("high", true),
          currentValue: "high",
        },
        { id: "fastMode", label: m(msg("Fast Mode")), type: "boolean" },
        { id: "thinking", label: m(msg("Thinking intensity")), type: "boolean" },
      ];
}
