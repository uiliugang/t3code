import { describe, expect, it } from "vite-plus/test";

import { formatCookieHeader } from "./cookieHeader.ts";

describe("formatCookieHeader", () => {
  it("joins plain ASCII cookies and keeps empty values", () => {
    expect(
      formatCookieHeader([
        { name: "ssoid", value: "abc" },
        { name: "empty", value: "" },
      ]),
    ).toBe("ssoid=abc; empty=");
  });

  it("drops cookies that cannot travel in an HTTP header", () => {
    expect(
      formatCookieHeader([
        { name: "nick", value: "张三" },
        { name: "bad name", value: "x" },
        { name: "control", value: "a\nb" },
        { name: "", value: "nameless" },
      ]),
    ).toBe("");
  });
});
