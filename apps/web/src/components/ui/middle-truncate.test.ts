import { describe, expect, it } from "vite-plus/test";

import { middleTruncateText, splitForMiddleTruncate } from "./middle-truncate";

describe("splitForMiddleTruncate", () => {
  it("keeps a short last path segment whole", () => {
    expect(splitForMiddleTruncate("feature/ui-polish")).toEqual({
      head: "feature/",
      tail: "ui-polish",
    });
  });
});

describe("middleTruncateText", () => {
  it("returns values within maxLength unchanged", () => {
    expect(middleTruncateText("main", 23)).toBe("main");
    expect(middleTruncateText("feature/ui-polish", 23)).toBe("feature/ui-polish");
  });

  it("middle-truncates long branch names consistently with MiddleTruncate", () => {
    expect(middleTruncateText("lg/remove-bot-page-buttons", 23)).toBe("lg/remove-bot-p…buttons");
    expect(middleTruncateText("lg/research-post-feasibility-deploy", 23)).toBe(
      "lg/research-post…deploy",
    );
  });

  it("handles narrow limits gracefully", () => {
    expect(middleTruncateText("feature/very-long-branch-name", 10)).toBe("featu…name");
    expect(middleTruncateText("feature/very-long-branch-name", 1)).toBe("…");
    expect(middleTruncateText("feature/very-long-branch-name", 0)).toBe("");
  });
});
