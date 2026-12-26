import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import type { ProviderReplayEntry } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { OpenCodeOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/OpenCodeAdapter.testkit.ts";
import {
  OPENCODE2_HTTP_PROTOCOL,
  OpenCode2OrchestratorReplayHarness,
} from "../src/orchestration-v2/Adapters/OpenCode2Adapter.testkit.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  readReplayFixtureTranscript,
  runReplayFixture,
  type ReplayFixtureCase,
} from "../testkit/ProviderReplayFixtures.ts";

// OpenCode fixtures are recorded against either the v1 or the v2 HTTP protocol.
function runOpenCodeReplayFixture(input: ReplayFixtureCase) {
  return readReplayFixtureTranscript(input.driver.transcriptFile).pipe(
    Effect.flatMap((transcript) =>
      transcript.protocol === OPENCODE2_HTTP_PROTOCOL
        ? runReplayFixture({ ...input, harness: OpenCode2OrchestratorReplayHarness })
        : runReplayFixture({ ...input, harness: OpenCodeOrchestratorReplayHarness }),
    ),
    Effect.provide(NodeCrypto.layerSecureRandom),
  );
}

describe("OpenCode replay fixtures", () => {
  itRunsReplayFixtures("opencode", runOpenCodeReplayFixture);

  it.effect(
    "completes a steered OpenCode turn and starts the queued turn after a missed delivery",
    () => {
      const fixture = findReplayFixture("opencode2_inbox");
      const driver = fixture?.providers[0];
      assert.isDefined(fixture);
      assert.isDefined(driver);
      return runOpenCodeReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver,
        transformTranscript: (transcript) => {
          const sessionID = transcript.metadata?.["nativeSessionId"];
          assert.isString(sessionID);
          return {
            ...transcript,
            entries: transcript.entries.flatMap((entry): ReadonlyArray<ProviderReplayEntry> => {
              if (entry.type !== "emit_inbound") return [entry];
              if (entry.label === "session.prompt.response.2") {
                return [reply("session.prompt", "<hang>")];
              }
              if (entry.label === "session.inbox.delivered.2") return [];
              if (entry.label !== "session.execution.succeeded") return [entry];
              return [
                undecodableEvent(entry),
                out("session.inbox.list", { sessionID }),
                reply("session.inbox.list", { data: [] }),
                out("message.list", { sessionID, order: "desc", limit: "50" }),
                reply("message.list", {
                  data: [
                    {
                      id: "msg_0eb7aed80002steeredTurnEnd",
                      time: { created: 1790657098035 },
                      type: "idle",
                      outcome: "succeeded",
                    },
                    {
                      id: "msg_0eb7ab3f0001ECNoIc3JkrrTSL",
                      time: { created: 1790657082353 },
                      type: "user",
                      text: "Also mention the word STEERED in your final reply.",
                    },
                  ],
                  cursor: {},
                }),
              ];
            }),
          };
        },
      });
    },
  );

  it.effect.each(
    (
      [
        ["opencode2_subagent", "session.execution.started.2"],
        ["opencode2_background", "session.execution.started.3"],
      ] as const
    ).flatMap(([fixtureName, label]) => {
      const fixture = findReplayFixture(fixtureName);
      const provider = fixture?.providers[0];
      return fixture === undefined || provider === undefined
        ? []
        : [[fixtureName, label, fixture, provider] as const];
    }),
  )(
    "runs %s when %s is an execution start this build cannot decode",
    ([fixtureName, label, fixture, provider]) =>
      runOpenCodeReplayFixture({
        fixtureName,
        buildInput: fixture.buildInput,
        driver: provider,
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.map((entry) =>
            entry.type === "emit_inbound" && entry.label === label
              ? undecodableEvent(entry)
              : entry,
          ),
        }),
      }),
  );
});

function undecodableEvent(entry: ProviderReplayEntry): ProviderReplayEntry {
  if (entry.type !== "emit_inbound") return entry;
  const frame = entry.frame as { readonly event: Record<string, unknown> };
  return { ...entry, frame: { ...frame, event: { ...frame.event, durable: "not-an-envelope" } } };
}

const out = (type: string, input?: unknown): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: input === undefined ? { type } : { type, input },
});
const reply = (operation: string, data: unknown): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: { type: "sdk.response", operation, data },
});
