import { assert, describe, it } from "@effect/vitest";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

import { composeDelegatedTaskPrompt } from "./subagentProjection.ts";

describe("composeDelegatedTaskPrompt", () => {
  it.each([
    {
      name: "returns task unchanged when profile prompt is empty",
      profilePrompt: "   ",
      text: "Inspect auth.ts",
      expected: "Inspect auth.ts",
    },
    {
      name: "prepends profile instructions for ordinary tasks",
      profilePrompt: "Inspect carefully for bugs.",
      text: "Check auth.ts",
      expected: "Inspect carefully for bugs.\n\nCheck auth.ts",
    },
    {
      name: "keeps a leading slash command first",
      profilePrompt: "Inspect carefully for bugs.",
      text: "/review check auth.ts  ",
      expected: "/review check auth.ts\n\nInspect carefully for bugs.",
    },
    {
      name: "preserves a single Ultrathink prefix and deduplicates it from profile instructions",
      profilePrompt: "Ultrathink: Inspect carefully for bugs.",
      text: "Ultrathink:\nCheck auth.ts",
      expected: "Ultrathink:\nInspect carefully for bugs.\n\nCheck auth.ts",
    },
    {
      name: "keeps a leading slash command right after Ultrathink",
      profilePrompt: "Inspect carefully for bugs.",
      text: "Ultrathink: /review check auth.ts",
      expected: "Ultrathink:\n/review check auth.ts\n\nInspect carefully for bugs.",
    },
    {
      name: "returns task unchanged when stripping Ultrathink leaves profile prompt empty",
      profilePrompt: "Ultrathink:   ",
      text: "Ultrathink: Check auth.ts",
      expected: "Ultrathink: Check auth.ts",
    },
    {
      name: "replaces attachment-only bootstrap placeholders without leaking them",
      profilePrompt: "Inspect carefully for bugs.",
      text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      expected: "Inspect carefully for bugs.",
    },
    {
      name: "preserves Ultrathink around attachment-only bootstrap placeholders",
      profilePrompt: "Inspect carefully for bugs.",
      text: `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
      expected: "Ultrathink:\nInspect carefully for bugs.",
    },
  ])("$name", ({ profilePrompt, text, expected }) => {
    assert.equal(composeDelegatedTaskPrompt(profilePrompt, text), expected);
  });
});
