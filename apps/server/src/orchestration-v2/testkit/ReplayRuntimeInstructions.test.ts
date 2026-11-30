import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, type ProviderReplayTranscript } from "@t3tools/contracts";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import { materializeReplayTranscriptRuntimeInstructions } from "./ReplayRuntimeInstructions.ts";

describe("materializeReplayTranscriptRuntimeInstructions", () => {
  it.each([
    { method: "session/set_config_option", params: { configId: "model", value: "model-b" } },
    { method: "session/set_model", params: { modelId: "model-b" } },
  ])("refreshes recorded notes after $method without duplicating them", ({ method, params }) => {
    const runtime = { driver: ProviderDriverKind.make("kiro"), model: "model-a" };
    const userPart = { type: "text", text: "Continue with the new model." };
    const recordedPart = { type: "text", text: "<runtime_info>Old model-b notes.</runtime_info>" };
    const promptEntry = {
      type: "expect_outbound" as const,
      frame: {
        kind: "request",
        method: "session/prompt",
        params: { sessionId: "session-1", prompt: [userPart, recordedPart] },
      },
    };
    const followupEntry = {
      ...promptEntry,
      frame: {
        ...promptEntry.frame,
        params: { ...promptEntry.frame.params, prompt: [userPart] },
      },
    };
    const transcript: ProviderReplayTranscript = {
      provider: "kiro",
      protocol: "acp.ndjson-jsonrpc",
      version: "1",
      scenario: "recorded-runtime-notes",
      entries: [
        {
          type: "expect_outbound",
          frame: { kind: "request", method, params: { sessionId: "session-1", ...params } },
        },
        promptEntry,
        {
          type: "emit_inbound",
          frame: {
            kind: "response",
            method: "session/prompt",
            result: { stopReason: "end_turn" },
          },
        },
        followupEntry,
      ],
    };

    const result = materializeReplayTranscriptRuntimeInstructions(transcript, runtime);

    expect(result.entries[1]).toEqual({
      ...promptEntry,
      frame: {
        ...promptEntry.frame,
        params: {
          ...promptEntry.frame.params,
          prompt: [
            userPart,
            { type: "text", text: buildRuntimeInstructions({ harness: "Kiro", model: "model-b" }) },
          ],
        },
      },
    });
    expect(result.entries[3]).toEqual(followupEntry);
    expect(promptEntry.frame.params.prompt).toEqual([userPart, recordedPart]);
    expect(materializeReplayTranscriptRuntimeInstructions(result, runtime)).toEqual(result);
  });

  it.each([undefined, "high"])(
    "refreshes Muse notes with the recorded session model and %s effort",
    (reasoningEffort) => {
      const runtime = { driver: ProviderDriverKind.make("muse"), model: "default-model" };
      const userParts = [
        { type: "text", text: "Continue." },
        { type: "image", data: "image-data", mimeType: "image/png" },
      ];
      const promptEntry = {
        type: "expect_outbound" as const,
        frame: {
          method: "turn/start",
          params: {
            sessionId: "session-1",
            reasoningEffort,
            input: [
              { type: "text", text: "<runtime_info>Old Muse notes.</runtime_info>" },
              ...userParts,
            ],
          },
        },
      };
      const transcript: ProviderReplayTranscript = {
        provider: "muse",
        protocol: "muse.msp-jsonl",
        version: "1",
        scenario: "recorded-runtime-notes",
        entries: [
          {
            type: "expect_outbound",
            frame: {
              method: "session/start",
              params: { sessionId: "session-1", modelId: "recorded-model" },
            },
          },
          promptEntry,
          promptEntry,
        ],
      };

      const result = materializeReplayTranscriptRuntimeInstructions(transcript, runtime);
      const expectedEntry = {
        ...promptEntry,
        frame: {
          ...promptEntry.frame,
          params: {
            ...promptEntry.frame.params,
            input: [
              {
                type: "text",
                text: buildRuntimeInstructions({
                  harness: "Muse Code",
                  model: "recorded-model",
                  reasoningEffort,
                }),
              },
              ...userParts,
            ],
          },
        },
      };
      expect(result.entries).toEqual([transcript.entries[0], expectedEntry, expectedEntry]);
      expect(materializeReplayTranscriptRuntimeInstructions(result, runtime)).toEqual(result);
    },
  );
});
