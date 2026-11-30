import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { composeDelegatedTaskPrompt, subagentThreadTitle } from "./subagentProjection.ts";

describe("subagentThreadTitle", () => {
  it("clips a long prompt without splitting a surrogate pair", () => {
    const title = (prompt: string) =>
      subagentThreadTitle({ parentTitle: "Parent", prompt, ordinal: 1 });

    expect(title(`${"a".repeat(68)}😀 and more work.`)).toBe(`${"a".repeat(68)}...`);
    expect(title(`${"a".repeat(67)}😀 and more work.`)).toBe(`${"a".repeat(67)}😀...`);
  });

  it("falls back to the default parent ordinal title for attachment-only bootstrap prompts", () => {
    expect(
      subagentThreadTitle({
        parentTitle: "Parent",
        prompt: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        ordinal: 2,
      }),
    ).toBe("Parent subagent 2");
    expect(
      subagentThreadTitle({
        parentTitle: "Parent",
        prompt: `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
        ordinal: 3,
      }),
    ).toBe("Parent subagent 3");
  });
});

describe("composeDelegatedTaskPrompt", () => {
  const dummyAttachment = [{ id: "att-1" } as never];

  it("returns the original text when profile prompt is empty or whitespace", () => {
    expect(composeDelegatedTaskPrompt(undefined, { text: "Hello", attachments: [] })).toBe("Hello");
    expect(composeDelegatedTaskPrompt("   \n ", { text: "Hello", attachments: [] })).toBe("Hello");
  });

  it("avoids trailing blank lines for empty or whitespace queued text", () => {
    expect(composeDelegatedTaskPrompt("  Review carefully.  ", { text: "", attachments: [] })).toBe(
      "Review carefully.",
    );
    expect(
      composeDelegatedTaskPrompt("  Review carefully.  ", { text: "   \n  ", attachments: [] }),
    ).toBe("Review carefully.");
  });

  it("does not leak attachment-only bootstrap placeholders into the composed task", () => {
    expect(
      composeDelegatedTaskPrompt("Review the files.", {
        text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        attachments: dummyAttachment,
      }),
    ).toBe("Review the files.");
    expect(
      composeDelegatedTaskPrompt("Review the files.", {
        text: `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
        attachments: dummyAttachment,
      }),
    ).toBe("Ultrathink:\nReview the files.");
  });

  it("keeps Ultrathink prefix at the beginning without duplicating it", () => {
    expect(
      composeDelegatedTaskPrompt("Check security first.", {
        text: "Ultrathink:\nInspect the login route",
        attachments: [],
      }),
    ).toBe("Ultrathink:\nCheck security first.\n\nInspect the login route");
    expect(
      composeDelegatedTaskPrompt("Ultrathink:\nCheck security first.", {
        text: "Ultrathink:\nInspect the login route",
        attachments: [],
      }),
    ).toBe("Ultrathink:\nCheck security first.\n\nInspect the login route");
  });

  it("keeps leading slash skill commands at the start of the prompt, even with attachments or Ultrathink", () => {
    expect(
      composeDelegatedTaskPrompt("Focus on edge cases.", {
        text: "/review check auth.ts",
        attachments: [],
      }),
    ).toBe("/review check auth.ts\n\nFocus on edge cases.");
    expect(
      composeDelegatedTaskPrompt("Focus on edge cases.", {
        text: "/review-ui check layout",
        attachments: dummyAttachment,
      }),
    ).toBe("/review-ui check layout\n\nFocus on edge cases.");
    expect(
      composeDelegatedTaskPrompt("Focus on edge cases.", {
        text: "Ultrathink:\n/review-ui check layout",
        attachments: dummyAttachment,
      }),
    ).toBe("Ultrathink:\n/review-ui check layout\n\nFocus on edge cases.");
  });
});
