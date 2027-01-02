import * as NodeAssert from "node:assert/strict";
import { T3_CODE_DEVICE_TOOL_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
  type T3CodeToolAvailability,
} from "./CodexDeveloperInstructions.ts";

const RECOMMENDED_ENTRY_SOFT_CAP_BYTES = 3_600;

const allJoined = (context: ReturnType<typeof buildCodexAdditionalContext>) =>
  Object.values(context)
    .map((entry) => entry.value)
    .join("\n\n");

describe("buildCodexAdditionalContext", () => {
  const scenarios: ReadonlyArray<T3CodeToolAvailability> = (["parent", "child"] as const).flatMap(
    (role) =>
      ([true, false] as const).flatMap((nativeSubagents) =>
        ([false, true] as const).flatMap((browser) =>
          ([false, true] as const).flatMap((device) =>
            (role === "parent" ? (["ordinary", "tracked"] as const) : (["ordinary"] as const)).map(
              (delivery) => ({
                role,
                nativeSubagents,
                browser,
                device,
                delivery,
              }),
            ),
          ),
        ),
      ),
  );

  it.each(scenarios)(
    "keeps every entry well below Codex's 4KB cap and preserves stable key order (%j)",
    (availability) => {
      const context = buildCodexAdditionalContext(
        { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
        availability,
      );
      const keys = Object.keys(context);
      NodeAssert.deepEqual(keys, [...keys].toSorted());

      for (const [key, entry] of Object.entries(context)) {
        // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
        const bytes = Buffer.byteLength(entry.value, "utf8");
        NodeAssert.ok(
          bytes <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
          `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES}-byte per-entry cap`,
        );
        NodeAssert.ok(
          bytes <= RECOMMENDED_ENTRY_SOFT_CAP_BYTES,
          `${key}: ${bytes} UTF-8 bytes exceeds the ${RECOMMENDED_ENTRY_SOFT_CAP_BYTES}-byte recommended headroom cap`,
        );
      }
    },
  );
});

describe("Codex runtime context", () => {
  it("flattens multiline metadata into single-line runtime info", () => {
    const instructions = runtimeInstructions({
      model: "gpt\n5.3\ncodex",
      reasoningEffort: " high\neffort ",
    });

    NodeAssert.match(instructions, /as gpt 5\.3 codex with high effort reasoning effort/);
    NodeAssert.doesNotMatch(instructions, /<runtime_info>[^<]*\n/);
  });
});

describe("Codex orchestration context", () => {
  it("routes subagents native first, preserves Codex terms, and isolates Claude/ACP terminology", () => {
    const context = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: true, nativeSubagents: true, role: "parent", delivery: "ordinary" },
    );
    const full = allJoined(context);
    const orchestration = Object.entries(context)
      .filter(([key]) => key.startsWith("t3_code_orchestration_"))
      .map(([, entry]) => entry.value)
      .join("\n");

    // Positive Codex assertions
    NodeAssert.ok(orchestration.includes("use your native tool (`spawn_agent`, then wait)"));
    NodeAssert.ok(orchestration.includes("for another provider's model (native types too)"));
    NodeAssert.ok(orchestration.includes("children past native slots"));
    NodeAssert.ok(orchestration.includes("Reviews/re-checks: new `delegate_task`"));
    NodeAssert.ok(orchestration.includes("never `t3_thread_send`"));
    NodeAssert.ok(orchestration.includes("`t3_theme_read`, then `t3_theme_set`"));

    // Strict negative harness isolation across the entire Codex additionalContext
    NodeAssert.ok(!full.includes("`Agent`"));
    NodeAssert.ok(!full.includes("run_in_background"));
    NodeAssert.ok(!full.includes("Monitor"));
    NodeAssert.ok(!full.includes("ScheduleWakeup"));
    NodeAssert.ok(!full.includes("ToolSearch"));
    NodeAssert.ok(!full.includes("acp-mcp-call"));
    NodeAssert.ok(!full.includes("inheritedOptions"));
    NodeAssert.ok(!full.includes("Prefer native"));
  });

  it("separates delegated child prompts from parent orchestration while keeping safety boundaries", () => {
    const parent = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: false, device: false, role: "parent" },
    );
    const child = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: false, device: false, role: "child" },
    );
    const childText = allJoined(child);

    NodeAssert.ok(parent.t3_code_orchestration_02 !== undefined);
    NodeAssert.equal(child.t3_code_orchestration_02, undefined);
    NodeAssert.ok(childText.includes("## T3 Code delegated child"));
    NodeAssert.ok(childText.includes("Do this task yourself"));
    NodeAssert.ok(childText.includes("`request_secret`"));
    NodeAssert.ok(childText.includes("PR <full URL>, head <SHA>, checks and reviews <state>"));
    NodeAssert.ok(childText.includes("Delegated children never watch or poll PRs"));
    NodeAssert.ok(!childText.includes("`t3_thread_launch`"));
    NodeAssert.ok(!childText.includes("`t3_environment_links`"));
    NodeAssert.ok(!childText.includes("`t3_theme_set`"));
    NodeAssert.ok(!childText.includes("Reviews/re-checks:"));
    NodeAssert.ok(!childText.includes("### Inline visuals"));
    NodeAssert.ok(!childText.includes("Monitor"));
    NodeAssert.ok(!childText.includes("ScheduleWakeup"));
  });

  it("separates ordinary coding from tracked Issue delivery", () => {
    const ordinary = allJoined(
      buildCodexAdditionalContext(
        { model: "gpt-6.1-sol" },
        { browser: false, device: false, delivery: "ordinary" },
      ),
    );
    const tracked = allJoined(
      buildCodexAdditionalContext(
        { model: "gpt-6.1-sol" },
        { browser: false, device: false, delivery: "tracked" },
      ),
    );

    NodeAssert.ok(ordinary.includes("`work_item_associate_issue`"));
    NodeAssert.ok(!ordinary.includes("`work_item_update_delivery_scope`"));
    NodeAssert.ok(!ordinary.includes("`work_item_confirm_delivery_scope`"));
    NodeAssert.ok(!ordinary.includes("`work_item_report_release`"));
    NodeAssert.ok(!ordinary.includes("`work_item_report_delivery_exception`"));

    NodeAssert.ok(tracked.includes("### Tracked delivery"));
    NodeAssert.ok(tracked.includes("`work_item_update_delivery_scope`"));
    NodeAssert.ok(tracked.includes("`work_item_confirm_delivery_scope`"));
    NodeAssert.ok(tracked.includes("`work_item_report_release`"));
    NodeAssert.ok(tracked.includes("`work_item_report_delivery_exception`"));
  });
});

describe("Codex browser and device context", () => {
  it("injects preview_* and verbatim device rules only when the session holds the capability", () => {
    const withBoth = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: true },
    );
    const browserOnly = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: false },
    );
    const neither = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: false, device: false },
    );

    const bothTools = withBoth.t3_code_orchestration_04?.value ?? "";
    NodeAssert.ok(bothTools.includes("## T3 Code browser"));
    NodeAssert.ok(bothTools.includes("`preview_*`"));
    NodeAssert.ok(bothTools.includes(T3_CODE_DEVICE_TOOL_INSTRUCTIONS));
    NodeAssert.ok(!bothTools.includes("ToolSearch"));

    NodeAssert.ok(
      (browserOnly.t3_code_orchestration_04?.value ?? "").includes("## T3 Code browser"),
    );
    NodeAssert.ok(
      !(browserOnly.t3_code_orchestration_04?.value ?? "").includes("## T3 Code devices"),
    );

    NodeAssert.equal(neither.t3_code_orchestration_04, undefined);
    NodeAssert.ok(!allJoined(neither).includes("preview_"));
    NodeAssert.ok(!allJoined(neither).includes("## T3 Code devices"));
  });
  it("includes <t3_agent_instructions> only when agentInstructions text is non-empty", () => {
    const withAgent = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      {
        browser: false,
        device: false,
        agentInstructions: {
          name: "Reviewer",
          revision: "rev-1",
          text: "Focus on correctness and edge cases.",
        },
      },
    );
    NodeAssert.ok(
      withAgent.t3_agent_instructions?.value.includes('<t3_agent_instructions name="Reviewer">'),
    );
    NodeAssert.ok(
      withAgent.t3_agent_instructions?.value.includes("Focus on correctness and edge cases."),
    );

    const withoutAgent = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: false, device: false },
    );
    NodeAssert.equal(withoutAgent.t3_agent_instructions, undefined);
  });

  it("chunks multi-byte agent instructions over 4,000 UTF-8 bytes without splitting code points", () => {
    const longText = "请优先检查边界条件与并发竞态🦊。\n".repeat(260);
    const context = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      {
        browser: false,
        device: false,
        agentInstructions: {
          name: "中文审查官",
          revision: "rev-long",
          text: longText,
        },
      },
    );

    NodeAssert.equal(context.t3_agent_instructions, undefined);
    const chunkKeys = Object.keys(context).filter((key) =>
      key.startsWith("t3_agent_instructions_"),
    );
    NodeAssert.ok(chunkKeys.length >= 3);
    NodeAssert.deepEqual(chunkKeys, [...chunkKeys].toSorted());

    const reconstructed = chunkKeys.map((key) => context[key]!.value).join("");
    for (const key of chunkKeys) {
      const value = context[key]!.value;
      const bytes = Buffer.byteLength(value, "utf8");
      NodeAssert.ok(
        bytes <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        `${key}: ${bytes} bytes exceeds ${CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES}`,
      );
      // No lone UTF-16 surrogates from splitting a surrogate pair.
      NodeAssert.doesNotMatch(
        value,
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
    }

    NodeAssert.ok(reconstructed.includes('<t3_agent_instructions name="中文审查官">'));
    NodeAssert.ok(reconstructed.includes(longText.trim()));
    NodeAssert.ok(reconstructed.endsWith("</t3_agent_instructions>"));
  });
});

function runtimeInstructions(runtime: Parameters<typeof buildCodexAdditionalContext>[0]) {
  return buildCodexAdditionalContext(runtime).t3_code_runtime!.value;
}
