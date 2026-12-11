import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  getBotHandoffVersion,
  mergeBotHandoffPrompt,
  queueBotHandoff,
  subscribeBotHandoff,
  takeBotHandoff,
} from "./botHandoff";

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

  it("notifies a mounted Bot page and bumps the version on every hand-off", () => {
    const environment = environmentId("queue:subscribed");
    const versions: number[] = [];
    const unsubscribe = subscribeBotHandoff(() => versions.push(getBotHandoffVersion()));
    const before = getBotHandoffVersion();

    queueBotHandoff(environment, "first");
    queueBotHandoff(environment, "second");

    expect(getBotHandoffVersion()).toBe(before + 2);
    expect(versions).toEqual([before + 1, before + 2]);

    unsubscribe();
    queueBotHandoff(environment, "third");
    expect(versions).toHaveLength(2);
    expect(takeBotHandoff(environment)).toBe("third");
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
