import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import {
  buildInstructionSections,
  type AgentInstructionBlock,
  type InstructionDeliveryMode,
  type InstructionRole,
  type InstructionSectionKey,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean | undefined;
  readonly role?: InstructionRole | undefined;
  readonly delivery?: InstructionDeliveryMode | undefined;
  readonly inlineVisuals?: boolean | undefined;
  readonly agentInstructions?: AgentInstructionBlock | null | undefined;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

export interface CodexRuntimeInfo {
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

const joinSections = (
  byKey: ReadonlyMap<InstructionSectionKey, string>,
  keys: ReadonlyArray<InstructionSectionKey>,
): string =>
  keys
    .map((key) => byKey.get(key))
    .filter((value): value is string => value !== undefined && value.length > 0)
    .join("\n\n");

function splitUtf8Chunks(value: string, maxBytes: number): ReadonlyArray<string> {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return [value];
  }
  const chunks: Array<string> = [];
  let start = 0;
  let currentBytes = 0;
  let i = 0;
  while (i < value.length) {
    const codePoint = value.codePointAt(i)!;
    const charLen = codePoint > 0xffff ? 2 : 1;
    const charBytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (currentBytes + charBytes > maxBytes && i > start) {
      chunks.push(value.slice(start, i));
      start = i;
      currentBytes = 0;
    }
    currentBytes += charBytes;
    i += charLen;
  }
  if (start < value.length) {
    chunks.push(value.slice(start));
  }
  return chunks;
}

function buildAgentInstructionEntries(
  agentSection: string | undefined,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  if (!agentSection) return {};
  const chunks = splitUtf8Chunks(agentSection, CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES);
  if (chunks.length === 1) {
    return { t3_agent_instructions: { kind: "application" as const, value: chunks[0]! } };
  }
  const padWidth = Math.max(2, String(chunks.length).length);
  const entries: Record<string, V2TurnStartParams__AdditionalContextEntry> = {};
  for (let index = 0; index < chunks.length; index += 1) {
    const suffix = String(index + 1).padStart(padWidth, "0");
    entries[`t3_agent_instructions_${suffix}`] = {
      kind: "application" as const,
      value: chunks[index]!,
    };
  }
  return entries;
}

/**
 * Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions.
 * Keys sort deterministically in Codex's emission order:
 * core -> delegation -> session capabilities (PR/visuals/delivery) -> browser/device tools -> runtime.
 */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const role = availability.role ?? "parent";
  const sections = buildInstructionSections({
    harness: "codex",
    delegation: availability.nativeSubagents === false ? "mcp" : "native",
    role,
    browser: availability.browser,
    device: availability.device,
    inlineVisuals: availability.inlineVisuals ?? role !== "child",
    delivery: availability.delivery ?? "ordinary",
    pullRequestLinking: true,
    themeRouting: true,
    ...(availability.agentInstructions === undefined
      ? {}
      : { agentInstructions: availability.agentInstructions }),
    runtime: { harness: "Codex", ...runtime },
  });
  const byKey = new Map(sections.map((section) => [section.key, section.content]));

  const core = byKey.get("core");
  const delegation = byKey.get("delegation");
  const capabilities = joinSections(byKey, ["inline_visuals", "delivery", "pull_request_linking"]);
  const tools = joinSections(byKey, ["browser", "device"]);
  const agentSection = byKey.get("agent_instructions");
  const runtimeSection = byKey.get("runtime");

  return {
    ...(core ? { t3_code_orchestration_01: { kind: "application" as const, value: core } } : {}),
    ...(delegation
      ? { t3_code_orchestration_02: { kind: "application" as const, value: delegation } }
      : {}),
    ...(capabilities
      ? { t3_code_orchestration_03: { kind: "application" as const, value: capabilities } }
      : {}),
    ...(tools ? { t3_code_orchestration_04: { kind: "application" as const, value: tools } } : {}),
    ...buildAgentInstructionEntries(agentSection),
    ...(runtimeSection
      ? { t3_code_runtime: { kind: "application" as const, value: runtimeSection } }
      : {}),
  };
}
