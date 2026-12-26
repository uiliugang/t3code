import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SkillFailureReason, SkillUpdatePolicy } from "./skills.ts";
import {
  SkillDefinition,
  SkillDigest,
  SkillId,
  SkillInstallation,
  SkillPropagationPolicy,
  SkillRelease,
  SkillReleaseCapabilities,
  SkillScope,
  SkillSourceRef,
  type SkillSourceKind,
} from "./skillsSync.ts";

export const MarketplaceSourceKind = Schema.Literals([
  "skillhub",
  "mtskills",
  "skills",
  "clawhub",
  "git",
  "marketplace",
]);
export type MarketplaceSourceKind = typeof MarketplaceSourceKind.Type;

export const MarketplaceDefaultPropagationMode = Schema.Literals(["trusted-all", "local-only"]);
export type MarketplaceDefaultPropagationMode = typeof MarketplaceDefaultPropagationMode.Type;

export const MarketplaceSourceDescriptor = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  kind: MarketplaceSourceKind,
  builtIn: Schema.Boolean,
  enabled: Schema.Boolean,
  defaultPropagation: MarketplaceDefaultPropagationMode,
  locator: Schema.optionalKey(Schema.String),
  capabilities: Schema.Struct({
    search: Schema.Boolean,
    browse: Schema.Boolean,
    evaluation: Schema.Boolean,
    removable: Schema.Boolean,
  }),
});
export type MarketplaceSourceDescriptor = typeof MarketplaceSourceDescriptor.Type;

export const MarketplaceSkillPopularity = Schema.Struct({
  downloads: Schema.optionalKey(NonNegativeInt),
  stars: Schema.optionalKey(NonNegativeInt),
  installs: Schema.optionalKey(NonNegativeInt),
  score: Schema.optionalKey(Schema.Number),
});
export type MarketplaceSkillPopularity = typeof MarketplaceSkillPopularity.Type;

export const MarketplaceSkillSummary = Schema.Struct({
  sourceId: TrimmedNonEmptyString,
  sourceKind: MarketplaceSourceKind,
  sourceLabel: TrimmedNonEmptyString,
  ref: SkillSourceRef,
  slug: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.String,
  descriptionZh: Schema.optionalKey(Schema.String),
  author: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  verified: Schema.optionalKey(Schema.Boolean),
  category: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  popularity: Schema.optionalKey(MarketplaceSkillPopularity),
  homepageUrl: Schema.optionalKey(Schema.String),
  updatedAt: Schema.optionalKey(IsoDateTime),
  defaultPropagation: MarketplaceDefaultPropagationMode,
});
export type MarketplaceSkillSummary = typeof MarketplaceSkillSummary.Type;

export const MarketplaceEvaluationDimension = Schema.Struct({
  name: TrimmedNonEmptyString,
  score: Schema.optionalKey(Schema.Number),
  reason: Schema.optionalKey(Schema.String),
});
export type MarketplaceEvaluationDimension = typeof MarketplaceEvaluationDimension.Type;

export const MarketplaceSecurityEvaluation = Schema.Struct({
  provider: Schema.Literals(["skillhub-trace", "clawhub-moderation"]),
  verdict: Schema.Literals(["safe", "caution", "warning", "unknown"]),
  overallScore: Schema.optionalKey(Schema.Number),
  summary: Schema.optionalKey(Schema.String),
  dimensions: Schema.optionalKey(Schema.Array(MarketplaceEvaluationDimension)),
  flags: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type MarketplaceSecurityEvaluation = typeof MarketplaceSecurityEvaluation.Type;

export const MarketplacePreviewFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  sizeBytes: NonNegativeInt,
  isScript: Schema.Boolean,
  isReference: Schema.Boolean,
  isSkillMd: Schema.Boolean,
});
export type MarketplacePreviewFile = typeof MarketplacePreviewFile.Type;

export const MarketplacePreviewId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
);
export type MarketplacePreviewId = typeof MarketplacePreviewId.Type;

export const MarketplacePreview = Schema.Struct({
  previewId: MarketplacePreviewId,
  sourceId: TrimmedNonEmptyString,
  sourceKind: MarketplaceSourceKind,
  sourceLabel: TrimmedNonEmptyString,
  ref: SkillSourceRef,
  declaredName: TrimmedNonEmptyString,
  description: Schema.String,
  digest: SkillDigest,
  versionLabel: Schema.optionalKey(Schema.String),
  capabilities: SkillReleaseCapabilities,
  skillMdText: Schema.String,
  skillMdTruncated: Schema.Boolean,
  files: Schema.Array(MarketplacePreviewFile),
  totalBytes: NonNegativeInt,
  evaluation: Schema.optionalKey(MarketplaceSecurityEvaluation),
  defaultPropagation: MarketplaceDefaultPropagationMode,
  expiresAt: IsoDateTime,
});
export type MarketplacePreview = typeof MarketplacePreview.Type;

export const MarketplaceSourceWarning = Schema.Struct({
  sourceId: TrimmedNonEmptyString,
  sourceLabel: TrimmedNonEmptyString,
  reason: SkillFailureReason,
  message: Schema.String,
});
export type MarketplaceSourceWarning = typeof MarketplaceSourceWarning.Type;

export const MarketplaceCatalogInput = Schema.Struct({});
export type MarketplaceCatalogInput = typeof MarketplaceCatalogInput.Type;

export const MarketplaceCatalogResult = Schema.Struct({
  sources: Schema.Array(MarketplaceSourceDescriptor),
});
export type MarketplaceCatalogResult = typeof MarketplaceCatalogResult.Type;

export const MarketplaceSort = Schema.Literals(["popular", "recent"]);
export type MarketplaceSort = typeof MarketplaceSort.Type;

export const MarketplaceSearchInput = Schema.Struct({
  sourceId: Schema.optionalKey(TrimmedNonEmptyString),
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  sort: Schema.optionalKey(MarketplaceSort),
  verifiedOnly: Schema.optionalKey(Schema.Boolean),
  page: Schema.optionalKey(PositiveInt),
  pageSize: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(50))),
});
export type MarketplaceSearchInput = typeof MarketplaceSearchInput.Type;

export const MarketplaceSearchResult = Schema.Struct({
  items: Schema.Array(MarketplaceSkillSummary),
  hasMore: Schema.Boolean,
  warnings: Schema.Array(MarketplaceSourceWarning),
});
export type MarketplaceSearchResult = typeof MarketplaceSearchResult.Type;

export const MarketplacePreviewInput = Schema.Struct({
  ref: SkillSourceRef,
  version: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
});
export type MarketplacePreviewInput = typeof MarketplacePreviewInput.Type;

export const MarketplaceInstallInput = Schema.Struct({
  previewId: MarketplacePreviewId,
  expectedDigest: SkillDigest,
  propagation: SkillPropagationPolicy,
  scope: SkillScope,
  policy: Schema.optionalKey(SkillUpdatePolicy),
});
export type MarketplaceInstallInput = typeof MarketplaceInstallInput.Type;

export const MarketplaceInstallResult = Schema.Struct({
  skillId: SkillId,
  definition: SkillDefinition,
  installation: SkillInstallation,
  release: SkillRelease,
});
export type MarketplaceInstallResult = typeof MarketplaceInstallResult.Type;

export function defaultMarketplacePropagationForKind(
  kind: SkillSourceKind,
): MarketplaceDefaultPropagationMode {
  switch (kind) {
    case "skillhub":
    case "skills":
    case "clawhub":
      return "trusted-all";
    case "mtskills":
    case "git":
    case "marketplace":
    case "local":
      return "local-only";
  }
}
