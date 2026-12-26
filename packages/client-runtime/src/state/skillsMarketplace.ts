import {
  defaultMarketplacePropagationForKind,
  type EnvironmentId,
  type MarketplacePreview,
  type MarketplaceSecurityEvaluation,
  type MarketplaceSkillSummary,
  type SkillDefinition,
  type SkillId,
  type SkillPropagationPolicy,
  type SkillSourceInput,
  type SkillSourceKind,
  type SkillSourceRef,
} from "@t3tools/contracts";

import type { MergedSkillsRegistry } from "./skills.ts";

const WHITESPACE_OR_CONTROL_PATTERN = /[\s\u0000-\u001f\u007f]/;
const NON_ASCII_PATTERN = /[^\u0000-\u007f]/;
const GIT_SCP_URL_PATTERN =
  /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})@([a-zA-Z0-9][a-zA-Z0-9.-]{0,252}):([^:\s]+)$/;
const CUSTOM_SOURCE_ID_PREFIX = "custom-";
const MIXED_LABEL_HASH_LENGTH = 6;
const MAX_SKILL_KEY_LENGTH = 128;
const MAX_SOURCE_LABEL_LENGTH = 120;

export interface MarketplaceInstalledSkillMatch {
  readonly installed: boolean;
  readonly skillId: SkillId | null;
  readonly installedOnTargetEnv: boolean;
  readonly scopeKind: "shared" | "local-only" | null;
}

export type MarketplacePreviewRiskLevel = "low" | "caution" | "high";

export interface MarketplacePreviewRiskSummary {
  readonly hasExecutableScripts: boolean;
  readonly scriptCount: number;
  readonly hasHooks: boolean;
  readonly hasAllowedTools: boolean;
  readonly hasContextFork: boolean;
  readonly evaluationVerdict: MarketplaceSecurityEvaluation["verdict"] | null;
  readonly riskLevel: MarketplacePreviewRiskLevel;
}

export type CustomMarketplaceSourceErrorReason = "empty-label" | "empty-url" | "invalid-url";

export type BuildCustomMarketplaceSourceResult =
  | { readonly ok: true; readonly source: SkillSourceInput }
  | { readonly ok: false; readonly reason: CustomMarketplaceSourceErrorReason };

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

function sourcesMatch(left: SkillSourceRef, right: SkillSourceRef): boolean {
  const leftLocator = normalizeKey(left.locator);
  const rightLocator = normalizeKey(right.locator);
  if (leftLocator.length === 0 || rightLocator.length === 0) {
    return false;
  }
  return (
    left.kind === right.kind &&
    leftLocator === rightLocator &&
    normalizeKey(left.requestedSkill) === normalizeKey(right.requestedSkill)
  );
}

export function resolveMarketplaceDefaultPropagation(
  kind: SkillSourceKind,
  targetEnvironmentId: EnvironmentId,
): SkillPropagationPolicy {
  return defaultMarketplacePropagationForKind(kind) === "trusted-all"
    ? { mode: "trusted-all" }
    : { mode: "local-only", originEnvironmentId: targetEnvironmentId };
}

interface MatchCandidate {
  readonly scopeKind: "shared" | "local-only";
  readonly definition: SkillDefinition;
  readonly installedOnTargetEnv: boolean;
}

function compareMatchCandidates(left: MatchCandidate, right: MatchCandidate): number {
  if (left.installedOnTargetEnv !== right.installedOnTargetEnv) {
    return left.installedOnTargetEnv ? -1 : 1;
  }
  if (left.scopeKind !== right.scopeKind) {
    return left.scopeKind === "shared" ? -1 : 1;
  }
  return compareStrings(left.definition.id, right.definition.id);
}

export function findInstalledSkillMatch(
  registry: MergedSkillsRegistry,
  item: Pick<MarketplaceSkillSummary, "name" | "slug" | "ref">,
  targetEnvironmentId?: EnvironmentId | null,
): MarketplaceInstalledSkillMatch {
  const candidates: Array<MatchCandidate> = [];

  for (const definition of registry.definitions) {
    if (definition.deleted.value !== null) continue;
    const installation =
      targetEnvironmentId != null
        ? registry.installationsBySkillId.get(definition.id)?.get(targetEnvironmentId)
        : undefined;
    candidates.push({
      scopeKind: "shared",
      definition,
      installedOnTargetEnv: installation !== undefined && installation.installedDigest !== null,
    });
  }

  if (targetEnvironmentId != null) {
    const targetLocalEntries =
      registry.localOnlyByEnvironment.get(targetEnvironmentId) ??
      registry.localOnlySkills.filter((entry) => entry.originEnvironmentId === targetEnvironmentId);
    for (const entry of targetLocalEntries) {
      if (entry.originEnvironmentId !== targetEnvironmentId) continue;
      if (entry.definition.deleted.value !== null) continue;
      candidates.push({
        scopeKind: "local-only",
        definition: entry.definition,
        installedOnTargetEnv:
          entry.installation !== null && entry.installation.installedDigest !== null,
      });
    }
  }

  const sourceMatches = candidates
    .filter((candidate) => sourcesMatch(candidate.definition.meta.value.source, item.ref))
    .sort(compareMatchCandidates);
  if (sourceMatches[0] !== undefined) {
    return {
      installed: true,
      skillId: sourceMatches[0].definition.id,
      installedOnTargetEnv: sourceMatches[0].installedOnTargetEnv,
      scopeKind: sourceMatches[0].scopeKind,
    };
  }

  const targetKeys = new Set<string>();
  const normalizedName = normalizeKey(item.name);
  const normalizedSlug = normalizeKey(item.slug);
  if (normalizedName.length > 0) targetKeys.add(normalizedName);
  if (normalizedSlug.length > 0) targetKeys.add(normalizedSlug);

  if (targetKeys.size > 0) {
    const idMatches = candidates
      .filter((candidate) => targetKeys.has(normalizeKey(candidate.definition.id)))
      .sort(compareMatchCandidates);
    if (idMatches[0] !== undefined) {
      return {
        installed: true,
        skillId: idMatches[0].definition.id,
        installedOnTargetEnv: idMatches[0].installedOnTargetEnv,
        scopeKind: idMatches[0].scopeKind,
      };
    }

    const nameMatches = candidates
      .filter((candidate) => targetKeys.has(normalizeKey(candidate.definition.meta.value.name)))
      .sort(compareMatchCandidates);
    if (nameMatches[0] !== undefined) {
      return {
        installed: true,
        skillId: nameMatches[0].definition.id,
        installedOnTargetEnv: nameMatches[0].installedOnTargetEnv,
        scopeKind: nameMatches[0].scopeKind,
      };
    }
  }

  return {
    installed: false,
    skillId: null,
    installedOnTargetEnv: false,
    scopeKind: null,
  };
}

export function classifyMarketplacePreviewRisks(
  preview: Pick<MarketplacePreview, "capabilities" | "evaluation" | "files">,
): MarketplacePreviewRiskSummary {
  const scriptCount = preview.files.reduce((count, file) => count + (file.isScript ? 1 : 0), 0);
  const hasExecutableScripts = preview.capabilities.hasScripts || scriptCount > 0;
  const hasHooks =
    preview.capabilities.hasHooks || preview.capabilities.nativeFeaturesRequired.includes("hooks");
  const hasAllowedTools =
    (preview.capabilities.allowedTools !== undefined &&
      preview.capabilities.allowedTools.length > 0) ||
    preview.capabilities.nativeFeaturesRequired.includes("allowed-tools");
  const hasContextFork =
    preview.capabilities.contextMode === "fork" ||
    preview.capabilities.nativeFeaturesRequired.includes("context-fork");
  const evaluationVerdict = preview.evaluation?.verdict ?? null;

  const riskLevel: MarketplacePreviewRiskLevel =
    evaluationVerdict === "warning"
      ? "high"
      : hasExecutableScripts || hasHooks || evaluationVerdict === "caution"
        ? "caution"
        : "low";

  return {
    hasExecutableScripts,
    scriptCount,
    hasHooks,
    hasAllowedTools,
    hasContextFork,
    evaluationVerdict,
    riskLevel,
  };
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

function isSafeGitRef(ref: string): boolean {
  if (
    ref.length === 0 ||
    ref.length > 255 ||
    ref.startsWith("-") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.endsWith(".lock") ||
    WHITESPACE_OR_CONTROL_PATTERN.test(ref) ||
    ref.includes("..") ||
    ref.includes("@{") ||
    /[~^:?*[\\]/.test(ref)
  ) {
    return false;
  }
  return true;
}

function validateCustomSourceUrl(
  trimmedUrl: string,
):
  | { readonly ok: true; readonly pathForInference: string; readonly isHttpOrHttps: boolean }
  | { readonly ok: false } {
  if (trimmedUrl.length === 0) {
    return { ok: false };
  }

  const hashIndex = trimmedUrl.indexOf("#");
  const base = hashIndex >= 0 ? trimmedUrl.slice(0, hashIndex) : trimmedUrl;
  if (hashIndex >= 0) {
    const ref = trimmedUrl.slice(hashIndex + 1);
    if (base.length === 0 || !isSafeGitRef(ref)) {
      return { ok: false };
    }
  }

  if (base.length === 0 || base.startsWith("-") || WHITESPACE_OR_CONTROL_PATTERN.test(base)) {
    return { ok: false };
  }

  const lower = base.toLowerCase();
  if (
    lower.startsWith("file:") ||
    lower.startsWith("ext:") ||
    lower.startsWith("data:") ||
    lower.startsWith("javascript:") ||
    base.includes("::")
  ) {
    return { ok: false };
  }

  if (lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("ssh://")) {
    let parsed: URL;
    try {
      parsed = new URL(base);
    } catch {
      return { ok: false };
    }
    if (parsed.hostname.length === 0 || parsed.hostname.startsWith("-")) {
      return { ok: false };
    }
    if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
      return { ok: false };
    }
    if (parsed.protocol === "ssh:") {
      if (parsed.username.length > 0) {
        let decodedUsername: string;
        try {
          decodedUsername = decodeURIComponent(parsed.username);
        } catch {
          return { ok: false };
        }
        if (
          parsed.username.startsWith("-") ||
          decodedUsername.startsWith("-") ||
          WHITESPACE_OR_CONTROL_PATTERN.test(parsed.username) ||
          WHITESPACE_OR_CONTROL_PATTERN.test(decodedUsername)
        ) {
          return { ok: false };
        }
      }
      let decodedHostname: string;
      try {
        decodedHostname = decodeURIComponent(parsed.hostname);
      } catch {
        return { ok: false };
      }
      if (decodedHostname.startsWith("-") || WHITESPACE_OR_CONTROL_PATTERN.test(decodedHostname)) {
        return { ok: false };
      }
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "ssh:") {
      return { ok: false };
    }
    return {
      ok: true,
      pathForInference: parsed.pathname,
      isHttpOrHttps: parsed.protocol === "https:" || parsed.protocol === "http:",
    };
  }

  const scpMatch = GIT_SCP_URL_PATTERN.exec(base);
  if (scpMatch) {
    const repoPath = scpMatch[3]!;
    if (
      repoPath.startsWith("-") ||
      repoPath.startsWith("/") ||
      repoPath.includes("\\") ||
      repoPath.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      return { ok: false };
    }
    return { ok: true, pathForInference: repoPath, isHttpOrHttps: false };
  }

  return { ok: false };
}

function slugifySegment(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function buildCustomSourceId(label: string, trimmedUrl: string): string {
  const labelSlug = slugifySegment(label);
  const maxSlugLength = MAX_SKILL_KEY_LENGTH - CUSTOM_SOURCE_ID_PREFIX.length;

  if (labelSlug.length > 0 && NON_ASCII_PATTERN.test(label)) {
    const hash6 = fnv1aHex(`${label}\0${trimmedUrl}`).slice(0, MIXED_LABEL_HASH_LENGTH);
    const maxPrefixLength = maxSlugLength - MIXED_LABEL_HASH_LENGTH - 1;
    const boundedPrefix = labelSlug.slice(0, maxPrefixLength).replace(/-+$/, "");
    const mixedSlug = boundedPrefix.length > 0 ? `${boundedPrefix}-${hash6}` : hash6;
    return `${CUSTOM_SOURCE_ID_PREFIX}${mixedSlug}`;
  }

  const urlWithoutScheme = trimmedUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
  const fallbackSlug = slugifySegment(urlWithoutScheme) || fnv1aHex(trimmedUrl);
  const rawSlug = labelSlug.length > 0 ? labelSlug : fallbackSlug;
  const boundedSlug = rawSlug.slice(0, maxSlugLength).replace(/-+$/, "");
  return `${CUSTOM_SOURCE_ID_PREFIX}${boundedSlug.length > 0 ? boundedSlug : fnv1aHex(trimmedUrl)}`;
}

export function buildCustomMarketplaceSourceInput(input: {
  readonly label: string;
  readonly url: string;
  readonly kind?: "git" | "marketplace" | undefined;
}): BuildCustomMarketplaceSourceResult {
  const trimmedLabel = input.label.trim();
  if (trimmedLabel.length === 0) {
    return { ok: false, reason: "empty-label" };
  }

  const trimmedUrl = input.url.trim();
  if (trimmedUrl.length === 0) {
    return { ok: false, reason: "empty-url" };
  }

  const validated = validateCustomSourceUrl(trimmedUrl);
  if (!validated.ok) {
    return { ok: false, reason: "invalid-url" };
  }

  const kind: "git" | "marketplace" =
    input.kind !== undefined
      ? input.kind
      : validated.isHttpOrHttps && validated.pathForInference.toLowerCase().endsWith(".json")
        ? "marketplace"
        : "git";
  const safeLabel = trimmedLabel.slice(0, MAX_SOURCE_LABEL_LENGTH);

  return {
    ok: true,
    source: {
      id: buildCustomSourceId(safeLabel, trimmedUrl),
      label: safeLabel,
      kind,
      enabled: true,
      executable: "",
      registry: trimmedUrl,
    },
  };
}

export function formatMarketplacePopularityCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count < 1_000) return String(Math.floor(count));
  if (count < 999_950) return `${(count / 1_000).toFixed(1)}k`;
  if (count < 999_950_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${(count / 1_000_000_000).toFixed(1)}B`;
}
