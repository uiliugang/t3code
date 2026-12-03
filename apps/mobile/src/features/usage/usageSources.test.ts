import {
  EnvironmentId,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { collectUsageSourceGroups } from "./usageSources";

const first = EnvironmentId.make("first");
const second = EnvironmentId.make("second");
const snapshot = {
  id: UsageLimitSourceId.make("http-quota"),
  kind: "http",
  label: "Quota",
  checkedAt: "2026-12-03T00:00:00.000Z",
  accounts: [],
  quotaAccounts: [{ id: "api", label: "Claude API", windows: [] }],
} as UsageLimitSourceSnapshot;

describe("mobile usage source groups", () => {
  it("lists HTTP sources from settings, keeping disabled ones without readings", () => {
    const groups = collectUsageSourceGroups(
      new Map([
        [
          first,
          {
            entry: { target: { label: "Laptop" } },
            serverConfig: {
              settings: {
                usageLimitSources: {
                  [UsageLimitSourceId.make("http-disabled")]: {
                    kind: "http",
                    url: "https://disabled.test/usage",
                    managementKey: "",
                    enabled: false,
                  },
                  [UsageLimitSourceId.make("hub")]: {
                    kind: "cliproxy",
                    url: "https://hub.test",
                    managementKey: "",
                    enabled: true,
                  },
                },
              },
              usageLimitSources: [],
            },
          },
        ],
        [
          second,
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: {
              settings: {
                usageLimitSources: {
                  [UsageLimitSourceId.make("http-quota")]: {
                    kind: "http",
                    label: "Quota",
                    url: "https://quota.test/usage",
                    managementKey: "",
                    enabled: true,
                  },
                },
              },
              usageLimitSources: [snapshot],
            },
          },
        ],
      ]),
    );

    expect(
      groups.map((group) => ({
        label: group.label,
        entries: group.entries.map((entry) => ({
          id: entry.id,
          enabled: entry.source.enabled,
          hasSnapshot: entry.snapshot !== undefined,
        })),
      })),
    ).toEqual([
      {
        label: "Desktop",
        entries: [{ id: "http-quota", enabled: true, hasSnapshot: true }],
      },
      {
        label: "Laptop",
        entries: [{ id: "http-disabled", enabled: false, hasSnapshot: false }],
      },
    ]);
  });
});
