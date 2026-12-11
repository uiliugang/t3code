import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { mergeBotHandoffPrompt, queueBotHandoff, takeBotHandoff } from "./botHandoff";

const environmentId = (value: string) => value as EnvironmentId;

describe("bot hand-off queue", () => {
  it("keeps pending prompts isolated per environment and drains each once", () => {
    const queued = environmentId("queue:queued");
    const untouched = environmentId("queue:untouched");

    queueBotHandoff(queued, "first prompt");

    expect(takeBotHandoff(untouched)).toBeNull();
    expect(takeBotHandoff(queued)).toBe("first prompt");
    expect(takeBotHandoff(queued)).toBeNull();
  });

  it("replaces an older prompt for the same environment", () => {
    const environment = environmentId("queue:replace");

    queueBotHandoff(environment, "older");
    queueBotHandoff(environment, "newer");

    expect(takeBotHandoff(environment)).toBe("newer");
  });
});

describe("mergeBotHandoffPrompt", () => {
  it("writes the hand-off verbatim into an empty draft", () => {
    expect(mergeBotHandoffPrompt(null, "take this")).toBe("take this");
    expect(mergeBotHandoffPrompt(undefined, "take this")).toBe("take this");
    expect(mergeBotHandoffPrompt("   \n", "take this")).toBe("take this");
  });

  it("appends to an existing draft instead of replacing what the reader typed", () => {
    expect(mergeBotHandoffPrompt("my own note", "hand-off")).toBe("my own note\n\nhand-off");
    expect(mergeBotHandoffPrompt("  keep spacing  ", "hand-off")).toBe(
      "  keep spacing  \n\nhand-off",
    );
  });

  it("keeps the existing draft when the incoming prompt is blank", () => {
    expect(mergeBotHandoffPrompt("my own note", "   ")).toBe("my own note");
    expect(mergeBotHandoffPrompt(null, "")).toBe("");
  });
});
