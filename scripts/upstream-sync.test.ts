import { describe, expect, it } from "@effect/vitest";

import { classifyCommit, localeOf, type UpstreamSyncRules } from "./upstream-sync.ts";

const rules: UpstreamSyncRules = {
  upstreamRemote: "upstream",
  upstreamBranch: "main",
  localBase: "main",
  keepLocales: ["en", "zh"],
  paths: {
    skip: [
      "packages/source-control-tanstack-source/",
      "packages/source-control-gitcafe/",
      "infra/relay/",
    ],
    optional: ["docs/"],
  },
  skipCommits: { deadbeef00: "明确排除" },
  optionalCommits: { cafebabe00: "可选" },
  partialCommits: {
    feedface00: {
      reason: "只取已启用平台",
      keepPaths: ["packages/source-control-github/"],
    },
  },
};

describe("upstream sync classification", () => {
  it("reads the locale from a translation path", () => {
    expect(localeOf("apps/web/src/i18n/translations/zh.json")).toBe("zh");
    expect(localeOf("apps/web/src/i18n/translations/ru.json")).toBe("ru");
    expect(localeOf("apps/web/src/i18n/translations/zh-CN.json")).toBe("zh-CN");
    expect(localeOf("apps/web/src/App.tsx")).toBeUndefined();
  });

  it("syncs ordinary code", () => {
    expect(
      classifyCommit("11111111", ["apps/web/src/App.tsx", "docs/user/appearance.md"], rules).kind,
    ).toBe("sync");
  });

  it("skips a commit that only touches a removed integration", () => {
    const result = classifyCommit(
      "22222222",
      ["packages/source-control-tanstack-source/src/server/driver.ts"],
      rules,
    );
    expect(result.kind).toBe("skip");
    expect(result.excluded).toHaveLength(1);
  });

  it("skips a commit that only changes a locale the fork does not ship", () => {
    expect(classifyCommit("33333333", ["apps/web/src/i18n/translations/ru.json"], rules).kind).toBe(
      "skip",
    );
    expect(classifyCommit("33333334", ["apps/marketing/src/i18n/ru.ts"], rules).kind).toBe("skip");
  });

  it("keeps marketing infrastructure and shipped locales in mixed changes", () => {
    const result = classifyCommit(
      "44444445",
      [
        "apps/marketing/src/i18n/index.ts",
        "apps/marketing/src/i18n/locales.ts",
        "apps/marketing/src/i18n/en.ts",
        "apps/marketing/src/i18n/zh.ts",
        "apps/marketing/src/i18n/pt-BR.ts",
      ],
      rules,
    );
    expect(result.kind).toBe("partial");
    expect(result.excluded).toEqual(["apps/marketing/src/i18n/pt-BR.ts"]);
    expect(result.kept).toHaveLength(4);
  });

  it("drops unshipped locales from a mixed commit", () => {
    const result = classifyCommit(
      "44444444",
      [
        "apps/web/src/App.tsx",
        "apps/web/src/i18n/translations/en.json",
        "apps/web/src/i18n/translations/zh.json",
        "apps/web/src/i18n/translations/ru.json",
      ],
      rules,
    );
    expect(result.kind).toBe("partial");
    expect(result.kept).toEqual([
      "apps/web/src/App.tsx",
      "apps/web/src/i18n/translations/en.json",
      "apps/web/src/i18n/translations/zh.json",
    ]);
    expect(result.excluded).toEqual(["apps/web/src/i18n/translations/ru.json"]);
  });

  it("skips relay-only commits and treats docs as optional", () => {
    expect(classifyCommit("55555555", ["infra/relay/src/worker.ts"], rules).kind).toBe("skip");
    expect(classifyCommit("55555556", ["docs/user/source-control.md"], rules).kind).toBe(
      "optional",
    );
  });

  it("drops relay files from a mixed commit", () => {
    const result = classifyCommit(
      "66666666",
      ["apps/server/src/ws.ts", "infra/relay/src/worker.ts"],
      rules,
    );
    expect(result.kind).toBe("partial");
    expect(result.kept).toEqual(["apps/server/src/ws.ts"]);
    expect(result.excluded).toEqual(["infra/relay/src/worker.ts"]);
  });

  it("honors explicit skip and optional commit lists", () => {
    expect(classifyCommit("deadbeef00", ["apps/web/src/App.tsx"], rules).kind).toBe("skip");
    expect(classifyCommit("cafebabe00", ["apps/web/src/App.tsx"], rules).kind).toBe("optional");
  });

  it("keeps only the listed paths for a partial commit", () => {
    const result = classifyCommit(
      "feedface00",
      [
        "packages/source-control-github/src/server/GitHubSourceControlProvider.ts",
        "packages/source-control-bitbucket/src/server/BitbucketApi.ts",
      ],
      rules,
    );
    expect(result.kind).toBe("partial");
    expect(result.kept).toEqual([
      "packages/source-control-github/src/server/GitHubSourceControlProvider.ts",
    ]);
    expect(result.excluded).toEqual([
      "packages/source-control-bitbucket/src/server/BitbucketApi.ts",
    ]);
  });
});
