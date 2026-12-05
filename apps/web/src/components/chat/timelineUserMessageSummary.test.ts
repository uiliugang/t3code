import { expect, it } from "vite-plus/test";

import { automationMessageSummary } from "./timelineUserMessageSummary";

const hidden = "Hidden in privacy mode";
const prompt = "First line of the prompt\nSecond line";

it("prefers the automation task name over the prompt excerpt, even in privacy mode", () => {
  expect(automationMessageSummary("Nightly release", prompt, true, hidden)).toBe("Nightly release");
  expect(automationMessageSummary("Nightly release", prompt, false, hidden)).toBe(
    "Nightly release",
  );
});

it("hides only the prompt excerpt fallback in privacy mode", () => {
  expect(automationMessageSummary(undefined, prompt, true, hidden)).toBe(hidden);
  expect(automationMessageSummary(undefined, prompt, false, hidden)).toBe(
    "First line of the prompt",
  );
});
