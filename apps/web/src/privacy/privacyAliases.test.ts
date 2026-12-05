import { describe, expect, it } from "vite-plus/test";

import { privacyAliasCode } from "./privacyAliases";

describe("privacy aliases", () => {
  it("is stable for one scoped key and opaque for the real title", () => {
    const threadKey = "environment-a:thread-secret-title";
    expect(privacyAliasCode(threadKey)).toBe(privacyAliasCode(threadKey));
    expect(privacyAliasCode(threadKey)).toMatch(/^[0-9A-Z]{5}$/);
    expect(privacyAliasCode(threadKey)).not.toContain("SECRET");
  });

  it("separates different keys", () => {
    expect(privacyAliasCode("environment-a:thread-1")).not.toBe(
      privacyAliasCode("environment-a:thread-2"),
    );
    expect(privacyAliasCode("environment-a:thread-1")).not.toBe(
      privacyAliasCode("environment-b:thread-1"),
    );
  });
});
