import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { HttpQuotaResponse } from "./providerUsageLimits.ts";

const decodeHttpQuotaResponse = Schema.decodeUnknownSync(HttpQuotaResponse);

describe("HttpQuotaResponse", () => {
  it("keeps per-language labels supplied by an HTTP source", () => {
    const decoded = decodeHttpQuotaResponse({
      version: 1,
      accounts: [
        {
          id: "catpaw-personal",
          label: "Claude · Catpaw",
          windows: [
            {
              id: "catpaw_daily",
              kind: "other",
              label: "Daily",
              labels: { en: "Daily", "zh-CN": "日额度" },
              usedPercent: 62.91,
              resetsAt: "2026-12-01T16:00:00Z",
            },
          ],
        },
      ],
    });

    expect(decoded.accounts[0]?.windows[0]?.labels).toEqual({
      en: "Daily",
      "zh-CN": "日额度",
    });
  });

  it("still decodes windows without labels", () => {
    const decoded = decodeHttpQuotaResponse({
      version: 1,
      accounts: [
        {
          id: "legacy",
          label: "Legacy",
          windows: [
            {
              id: "daily",
              kind: "other",
              label: "Daily",
              usedPercent: 10,
            },
          ],
        },
      ],
    });

    expect(decoded.accounts[0]?.windows[0]?.labels).toBeUndefined();
  });
});
