import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, IsoDateTime } from "./baseSchemas.ts";
import { SkillSourceInput } from "./skills.ts";
import {
  defaultMarketplacePropagationForKind,
  MarketplaceCatalogInput,
  MarketplaceCatalogResult,
  MarketplaceDefaultPropagationMode,
  MarketplaceEvaluationDimension,
  MarketplaceInstallInput,
  MarketplaceInstallResult,
  MarketplacePreview,
  MarketplacePreviewFile,
  MarketplacePreviewId,
  MarketplacePreviewInput,
  MarketplaceSearchInput,
  MarketplaceSearchResult,
  MarketplaceSecurityEvaluation,
  MarketplaceSkillPopularity,
  MarketplaceSkillSummary,
  MarketplaceSort,
  MarketplaceSourceDescriptor,
  MarketplaceSourceKind,
  MarketplaceSourceWarning,
} from "./skillsMarketplace.ts";
import { SkillId, SkillSourceKind } from "./skillsSync.ts";
import { TagId } from "./tags.ts";

const decodeKind = Schema.decodeUnknownExit(SkillSourceKind);
const decodeSourceInput = Schema.decodeUnknownExit(SkillSourceInput);
const decodeMarketplaceKind = Schema.decodeUnknownExit(MarketplaceSourceKind);
const decodeCatalogInput = Schema.decodeSync(MarketplaceCatalogInput);
const decodeCatalogResult = Schema.decodeSync(MarketplaceCatalogResult);
const encodeCatalogResult = Schema.encodeSync(MarketplaceCatalogResult);
const decodeSourceDescriptor = Schema.decodeSync(MarketplaceSourceDescriptor);
const decodePopularity = Schema.decodeSync(MarketplaceSkillPopularity);
const decodeSummary = Schema.decodeSync(MarketplaceSkillSummary);
const decodeWarning = Schema.decodeSync(MarketplaceSourceWarning);
const decodeSearchInput = Schema.decodeSync(MarketplaceSearchInput);
const decodeSearchInputExit = Schema.decodeUnknownExit(MarketplaceSearchInput);
const decodeSort = Schema.decodeSync(MarketplaceSort);
const decodeDefaultPropagation = Schema.decodeSync(MarketplaceDefaultPropagationMode);
const decodeSearchResult = Schema.decodeSync(MarketplaceSearchResult);
const encodeSearchResult = Schema.encodeSync(MarketplaceSearchResult);
const decodeDimension = Schema.decodeSync(MarketplaceEvaluationDimension);
const decodeEvaluation = Schema.decodeSync(MarketplaceSecurityEvaluation);
const decodeEvaluationExit = Schema.decodeUnknownExit(MarketplaceSecurityEvaluation);
const decodePreviewFile = Schema.decodeSync(MarketplacePreviewFile);
const decodePreviewFileExit = Schema.decodeUnknownExit(MarketplacePreviewFile);
const decodePreviewIdExit = Schema.decodeUnknownExit(MarketplacePreviewId);
const decodePreviewInput = Schema.decodeSync(MarketplacePreviewInput);
const decodePreviewInputExit = Schema.decodeUnknownExit(MarketplacePreviewInput);
const decodePreview = Schema.decodeSync(MarketplacePreview);
const encodePreview = Schema.encodeSync(MarketplacePreview);
const decodeInstallInput = Schema.decodeSync(MarketplaceInstallInput);
const encodeInstallInput = Schema.encodeSync(MarketplaceInstallInput);
const decodeInstallInputExit = Schema.decodeUnknownExit(MarketplaceInstallInput);
const decodeInstallResult = Schema.decodeSync(MarketplaceInstallResult);
const encodeInstallResult = Schema.encodeSync(MarketplaceInstallResult);

const envId = EnvironmentId.make("env-market-1");
const skillId = SkillId.make("skill-market-demo");
const tagId = TagId.make("tag-core");
const now = IsoDateTime.make("2026-12-26T12:00:00.000Z");

const baseRef = {
  kind: "skillhub" as const,
  sourceId: "skillhub",
  locator: "skillhub/code-review",
  requestedSkill: "code-review",
  registry: "https://api.skillhub.cn",
};

const baseCapabilities = {
  hasScripts: true,
  hasReferences: true,
  hasHooks: false,
  allowedTools: ["Read", "Grep"],
  contextMode: "inline" as const,
  disableModelInvocation: false,
  userInvocable: true,
  nativeFeaturesRequired: ["allowed-tools" as const],
};

const baseScope = {
  environments: { mode: "selected" as const, ids: [envId] },
  tags: { mode: "selected" as const, ids: [tagId] },
};

const baseDefinition = {
  id: skillId,
  createdAt: now,
  createdByEnvironmentId: envId,
  meta: {
    value: {
      name: "code-review",
      description: "Automated pull request review checklist",
      source: baseRef,
      policy: "notify" as const,
    },
    clock: { physicalMs: 1_766_750_400_000, logical: 0, environmentId: envId },
  },
  desiredRelease: {
    value: {
      digest: "sha256-abc123",
      versionLabel: "1.2.0",
      changeKind: "manual" as const,
      updatedByEnvironmentId: envId,
    },
    clock: { physicalMs: 1_766_750_400_000, logical: 0, environmentId: envId },
  },
  propagation: {
    value: { mode: "trusted-all" as const },
    clock: { physicalMs: 1_766_750_400_000, logical: 0, environmentId: envId },
  },
  scope: {
    value: baseScope,
    clock: { physicalMs: 1_766_750_400_000, logical: 0, environmentId: envId },
  },
  deleted: {
    value: null,
    clock: { physicalMs: 1_766_750_400_000, logical: 0, environmentId: envId },
  },
};

const baseInstallation = {
  skillId,
  environmentId: envId,
  installedDigest: "sha256-abc123",
  actualDigest: "sha256-abc123",
  availableUpstreamDigest: null,
  status: "installed" as const,
  failureReason: null,
  failureDetail: null,
  localVersions: ["sha256-abc123"],
  cliExports: [],
  lastSyncedAt: now,
};

const baseRelease = {
  skillId,
  digest: "sha256-abc123",
  createdAt: now,
  label: "1.2.0",
  declaredName: "code-review",
  description: "Automated pull request review checklist",
  capabilities: baseCapabilities,
  fileCount: 3,
  totalBytes: 2048,
};

describe("skillsMarketplace schemas", () => {
  it("supports all seven SkillSourceKind values in SkillSourceKind and SkillSourceInput", () => {
    const allKinds = [
      "local",
      "skills",
      "mtskills",
      "skillhub",
      "clawhub",
      "marketplace",
      "git",
    ] as const;

    for (const kind of allKinds) {
      expect(Exit.isSuccess(decodeKind(kind)), kind).toBe(true);
      expect(
        Exit.isSuccess(
          decodeSourceInput({
            id: `src-${kind}`,
            label: `Source ${kind}`,
            kind,
            enabled: true,
            executable: "",
            registry: "",
          }),
        ),
        kind,
      ).toBe(true);
    }

    expect(Exit.isFailure(decodeKind("unknown"))).toBe(true);
    expect(Exit.isFailure(decodeMarketplaceKind("local"))).toBe(true);
    for (const kind of ["skillhub", "mtskills", "skills", "clawhub", "git", "marketplace"]) {
      expect(Exit.isSuccess(decodeMarketplaceKind(kind)), kind).toBe(true);
    }
  });

  it("round-trips catalog, search, preview, evaluation, and install schemas", () => {
    const sourceDescriptor = {
      id: "skillhub",
      label: "Tencent SkillHub",
      kind: "skillhub" as const,
      builtIn: true,
      enabled: true,
      defaultPropagation: "trusted-all" as const,
      locator: "https://api.skillhub.cn",
      capabilities: {
        search: true,
        browse: true,
        evaluation: true,
        removable: false,
      },
    };
    expect(decodeCatalogInput({})).toEqual({});
    expect(decodeCatalogResult(encodeCatalogResult({ sources: [sourceDescriptor] }))).toEqual({
      sources: [sourceDescriptor],
    });
    expect(decodeSourceDescriptor(sourceDescriptor)).toEqual(sourceDescriptor);

    const popularity = {
      downloads: 1200,
      stars: 88,
      installs: 430,
      score: 4.85,
    };
    expect(decodePopularity(popularity)).toEqual(popularity);

    const summary = {
      sourceId: "skillhub",
      sourceKind: "skillhub" as const,
      sourceLabel: "Tencent SkillHub",
      ref: baseRef,
      slug: "code-review",
      name: "Code Review",
      description: "Automated pull request review checklist",
      descriptionZh: "自动 PR 审查清单",
      author: "tencent",
      version: "1.2.0",
      verified: true,
      category: "engineering",
      tags: ["review", "git"],
      popularity,
      homepageUrl: "https://skillhub.cn/skills/code-review",
      updatedAt: now,
      defaultPropagation: "trusted-all" as const,
    };
    expect(decodeSummary(summary)).toEqual(summary);

    const warning = {
      sourceId: "clawhub",
      sourceLabel: "ClawHub",
      reason: "network" as const,
      message: "Request timed out after 15s.",
    };
    expect(decodeWarning(warning)).toEqual(warning);

    const searchInput = {
      sourceId: "skillhub",
      query: "code review",
      sort: "popular" as const,
      verifiedOnly: true,
      page: 1,
      pageSize: 20,
    };
    expect(decodeSearchInput(searchInput)).toEqual(searchInput);
    expect(decodeSearchInput({})).toEqual({});
    expect(decodeSort("recent")).toBe("recent");
    expect(decodeDefaultPropagation("local-only")).toBe("local-only");

    const searchResult = {
      items: [summary],
      hasMore: true,
      warnings: [warning],
    };
    expect(decodeSearchResult(encodeSearchResult(searchResult))).toEqual(searchResult);

    const dimension = {
      name: "Prompt Injection",
      score: 98.5,
      reason: "No unsafe instructions detected.",
    };
    expect(decodeDimension(dimension)).toEqual(dimension);

    const evaluation = {
      provider: "skillhub-trace" as const,
      verdict: "safe" as const,
      overallScore: 96,
      summary: "Passed TRACE static and behavioral evaluation.",
      dimensions: [dimension],
      flags: ["scripts-present"],
    };
    expect(decodeEvaluation(evaluation)).toEqual(evaluation);

    const previewFile = {
      path: "SKILL.md",
      sizeBytes: 1024,
      isScript: false,
      isReference: false,
      isSkillMd: true,
    };
    expect(decodePreviewFile(previewFile)).toEqual(previewFile);

    const previewInput = { ref: baseRef, version: "1.2.0" };
    expect(decodePreviewInput(previewInput)).toEqual(previewInput);

    const preview = {
      previewId: "pv_2026-12-26.abc123",
      sourceId: "skillhub",
      sourceKind: "skillhub" as const,
      sourceLabel: "Tencent SkillHub",
      ref: baseRef,
      declaredName: "code-review",
      description: "Automated pull request review checklist",
      digest: "sha256-abc123",
      versionLabel: "1.2.0",
      capabilities: baseCapabilities,
      skillMdText: "# Code Review\nCheck invariants carefully.",
      skillMdTruncated: false,
      files: [previewFile],
      totalBytes: 2048,
      evaluation,
      defaultPropagation: "trusted-all" as const,
      expiresAt: now,
    };
    expect(decodePreview(encodePreview(preview))).toEqual(preview);

    const installInput = {
      previewId: preview.previewId,
      expectedDigest: preview.digest,
      propagation: { mode: "local-only" as const, originEnvironmentId: envId },
      scope: baseScope,
      policy: "notify" as const,
    };
    expect(decodeInstallInput(encodeInstallInput(installInput))).toEqual(installInput);

    const installResult = {
      skillId,
      definition: baseDefinition,
      installation: baseInstallation,
      release: baseRelease,
    };
    expect(decodeInstallResult(encodeInstallResult(installResult))).toEqual(installResult);
  });

  it("rejects out-of-bounds previewId, expectedDigest, pageSize, query, and version values", () => {
    expect(Exit.isSuccess(decodePreviewIdExit("a".repeat(128)))).toBe(true);
    for (const invalidPreviewId of [
      "",
      "   ",
      "../escape",
      "a/b",
      "-leading-dash",
      ".leading-dot",
      "has space",
      "a".repeat(129),
    ]) {
      expect(Exit.isFailure(decodePreviewIdExit(invalidPreviewId)), invalidPreviewId).toBe(true);
    }

    const validInstall = {
      previewId: "preview-1",
      expectedDigest: "digest-valid-1",
      propagation: { mode: "trusted-all" as const },
      scope: { environments: { mode: "all" as const }, tags: { mode: "all" as const } },
    };
    expect(Exit.isSuccess(decodeInstallInputExit(validInstall))).toBe(true);
    for (const badDigest of ["", "   ", "../bad", "dir/file", "-bad", "d".repeat(129)]) {
      expect(
        Exit.isFailure(decodeInstallInputExit({ ...validInstall, expectedDigest: badDigest })),
        badDigest,
      ).toBe(true);
    }
    expect(
      Exit.isFailure(decodeInstallInputExit({ ...validInstall, previewId: "../escape" })),
    ).toBe(true);

    expect(
      Exit.isSuccess(decodeSearchInputExit({ query: "q".repeat(200), page: 1, pageSize: 50 })),
    ).toBe(true);
    expect(Exit.isFailure(decodeSearchInputExit({ query: "q".repeat(201) }))).toBe(true);
    expect(Exit.isFailure(decodeSearchInputExit({ pageSize: 51 }))).toBe(true);
    expect(Exit.isFailure(decodeSearchInputExit({ pageSize: 0 }))).toBe(true);
    expect(Exit.isFailure(decodeSearchInputExit({ pageSize: -1 }))).toBe(true);
    expect(Exit.isFailure(decodeSearchInputExit({ page: 0 }))).toBe(true);
    expect(Exit.isFailure(decodeSearchInputExit({ sort: "trending" }))).toBe(true);
    expect(Exit.isFailure(decodeSearchInputExit({ sourceId: "   " }))).toBe(true);

    expect(Exit.isSuccess(decodePreviewInputExit({ ref: baseRef, version: "v".repeat(128) }))).toBe(
      true,
    );
    expect(Exit.isFailure(decodePreviewInputExit({ ref: baseRef, version: "v".repeat(129) }))).toBe(
      true,
    );

    expect(
      Exit.isFailure(decodeEvaluationExit({ provider: "unknown-scanner", verdict: "safe" })),
    ).toBe(true);
    expect(
      Exit.isFailure(decodeEvaluationExit({ provider: "clawhub-moderation", verdict: "blocked" })),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeEvaluationExit({
          provider: "clawhub-moderation",
          verdict: "caution",
          flags: ["unverified-author"],
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isFailure(
        decodePreviewFileExit({
          path: "SKILL.md",
          sizeBytes: -1,
          isScript: false,
          isReference: false,
          isSkillMd: true,
        }),
      ),
    ).toBe(true);
  });

  it("maps every SkillSourceKind to its zero-leak default propagation mode", () => {
    expect(defaultMarketplacePropagationForKind("skillhub")).toBe("trusted-all");
    expect(defaultMarketplacePropagationForKind("skills")).toBe("trusted-all");
    expect(defaultMarketplacePropagationForKind("clawhub")).toBe("trusted-all");
    expect(defaultMarketplacePropagationForKind("mtskills")).toBe("local-only");
    expect(defaultMarketplacePropagationForKind("git")).toBe("local-only");
    expect(defaultMarketplacePropagationForKind("marketplace")).toBe("local-only");
    expect(defaultMarketplacePropagationForKind("local")).toBe("local-only");
  });
});
