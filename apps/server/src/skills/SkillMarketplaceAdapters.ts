import * as NodeUtil from "node:util";
import {
  defaultMarketplacePropagationForKind,
  IsoDateTime,
  skillFailureMessage,
  SkillManagerError,
  type MarketplaceEvaluationDimension,
  type MarketplaceSecurityEvaluation,
  type MarketplaceSkillPopularity,
  type MarketplaceSkillSummary,
  type MarketplaceSort,
  type MarketplaceSourceDescriptor,
  type MarketplaceSourceWarning,
  type SkillFailureReason,
  type SkillSource,
  type SkillSourceRef,
} from "@t3tools/contracts";
import { sanitizeFailureText } from "@t3tools/provider-core/server/failure";
import {
  isCommandMissingCause,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SkillMarketplaceArchive from "./SkillMarketplaceArchive.ts";
import type * as SkillPackages from "./SkillPackages.ts";

export const DEFAULT_SKILLHUB_BASE_URL = "https://api.skillhub.cn";
const DEFAULT_SKILLS_SH_BASE_URL = "https://skills.sh";
export const DEFAULT_CLAWHUB_BASE_URL = "https://clawhub.ai";

const CUSTOM_CATALOG_MAX_ENTRIES = 16;
const CUSTOM_CATALOG_TTL_MS = 5 * 60 * 1000;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const SAFE_SKILL_SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const isSkillManagerError = Schema.is(SkillManagerError);
const decodeIsoDateTimeOption = Schema.decodeUnknownOption(IsoDateTime);
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

interface CustomCatalogEntry {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly ref: SkillSourceRef;
  readonly author?: string;
  readonly version?: string;
  readonly category?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly updatedAt?: IsoDateTime;
}

interface CustomCatalogCacheItem {
  readonly expiresAtMs: number;
  readonly entries: ReadonlyArray<CustomCatalogEntry>;
}

export interface CustomCatalogCache {
  readonly get: (key: string) => Effect.Effect<ReadonlyArray<CustomCatalogEntry> | undefined>;
  readonly set: (key: string, entries: ReadonlyArray<CustomCatalogEntry>) => Effect.Effect<void>;
}

export const makeCustomCatalogCache = Effect.gen(function* () {
  const entriesRef = yield* Ref.make<Map<string, CustomCatalogCacheItem>>(new Map());

  // Cache operations run inside the custom-source search span.
  const get = Effect.fnUntraced(function* (key: string) {
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* Ref.modify(entriesRef, (current) => {
      const hit = current.get(key);
      if (hit === undefined) {
        return [undefined, current] as const;
      }
      const next = new Map(current);
      next.delete(key);
      if (nowMs >= hit.expiresAtMs) {
        return [undefined, next] as const;
      }
      next.set(key, hit);
      return [hit.entries, next] as const;
    });
  });

  const set = Effect.fnUntraced(function* (
    key: string,
    entries: ReadonlyArray<CustomCatalogEntry>,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const expiresAtMs = nowMs + CUSTOM_CATALOG_TTL_MS;
    yield* Ref.update(entriesRef, (current) => {
      const next = new Map<string, CustomCatalogCacheItem>();
      for (const [entryKey, item] of current) {
        if (entryKey !== key && nowMs < item.expiresAtMs) {
          next.set(entryKey, item);
        }
      }
      while (next.size >= CUSTOM_CATALOG_MAX_ENTRIES) {
        const oldestKey = next.keys().next().value;
        if (oldestKey === undefined) break;
        next.delete(oldestKey);
      }
      next.set(key, { expiresAtMs, entries });
      return next;
    });
  });

  return { get, set } satisfies CustomCatalogCache;
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readStringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function readNonNegativeInt(value: unknown): number | undefined {
  const num = readFiniteNumber(value);
  if (num === undefined || num < 0) return undefined;
  return Math.floor(num);
}

function readOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function readStringArray(value: unknown, limit = 32): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: Array<string> = [];
  const seen = new Set<string>();
  for (const item of value) {
    const text =
      readOptionalTrimmedString(item) ??
      (isPlainRecord(item) ? readOptionalTrimmedString(item.name) : undefined);
    if (text !== undefined && !seen.has(text)) {
      seen.add(text);
      result.push(text);
      if (result.length >= limit) break;
    }
  }
  return result.length > 0 ? result : undefined;
}

function toSafeHttpUrl(value: unknown): string | undefined {
  const raw = readOptionalTrimmedString(value);
  if (raw === undefined || raw.startsWith("-") || CONTROL_CHAR_PATTERN.test(raw)) {
    return undefined;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    if (parsed.hostname.length === 0) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function toIsoDateTime(value: unknown): IsoDateTime | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    const direct = decodeIsoDateTimeOption(trimmed);
    if (direct._tag === "Some") return direct.value;
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed)) return undefined;
    const utc = DateTime.make(parsed);
    if (Option.isNone(utc)) return undefined;
    const normalized = decodeIsoDateTimeOption(DateTime.formatIso(utc.value));
    return normalized._tag === "Some" ? normalized.value : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1_000_000_000_000 ? Math.floor(value * 1000) : Math.floor(value);
    const utc = DateTime.make(ms);
    if (Option.isNone(utc)) return undefined;
    const normalized = decodeIsoDateTimeOption(DateTime.formatIso(utc.value));
    return normalized._tag === "Some" ? normalized.value : undefined;
  }
  return undefined;
}

function buildPopularity(raw: {
  readonly downloads?: unknown;
  readonly stars?: unknown;
  readonly installs?: unknown;
  readonly score?: unknown;
}): MarketplaceSkillPopularity | undefined {
  const downloads = readNonNegativeInt(raw.downloads);
  const stars = readNonNegativeInt(raw.stars);
  const installs = readNonNegativeInt(raw.installs);
  const score = readFiniteNumber(raw.score);
  if (
    downloads === undefined &&
    stars === undefined &&
    installs === undefined &&
    score === undefined
  ) {
    return undefined;
  }
  return {
    ...(downloads !== undefined ? { downloads } : {}),
    ...(stars !== undefined ? { stars } : {}),
    ...(installs !== undefined ? { installs } : {}),
    ...(score !== undefined ? { score } : {}),
  };
}

function normalizeBaseUrl(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim().replace(/\/+$/, "") ?? "";
  return trimmed.length > 0 ? trimmed : fallback;
}

export function dedupeMarketplaceItems(
  items: ReadonlyArray<MarketplaceSkillSummary>,
): ReadonlyArray<MarketplaceSkillSummary> {
  const seen = new Set<string>();
  const result: Array<MarketplaceSkillSummary> = [];
  for (const item of items) {
    const key = `${item.sourceId}\0${item.ref.kind}\0${item.ref.locator}\0${item.ref.requestedSkill ?? ""}\0${item.slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function splitGitLocatorRef(locator: string): {
  readonly url: string;
  readonly ref: string | undefined;
} | null {
  const hashIndex = locator.indexOf("#");
  if (hashIndex === -1) return { url: locator, ref: undefined };
  const url = locator.slice(0, hashIndex);
  const ref = locator.slice(hashIndex + 1);
  if (url.length === 0 || ref.trim().length === 0) return null;
  return { url, ref };
}

function skillHubHeaders(
  environment: NodeJS.ProcessEnv,
): Readonly<Record<string, string>> | undefined {
  const apiKey = environment.SKILLHUB_API_KEY?.trim();
  return apiKey ? { "X-API-Key": apiKey } : undefined;
}

function clawHubHeaders(
  environment: NodeJS.ProcessEnv,
): Readonly<Record<string, string>> | undefined {
  const token = environment.CLAWHUB_TOKEN?.trim();
  return token ? { Authorization: `Bearer ${token}` } : undefined;
}

export interface MarketplaceCatalogContext {
  readonly sources: ReadonlyArray<SkillSource>;
  readonly meituanIntegrationEnabled: boolean;
}

export function buildMarketplaceCatalog(
  context: MarketplaceCatalogContext,
): ReadonlyArray<MarketplaceSourceDescriptor> {
  const savedSkillHub = context.sources.find(
    (source) => source.id === "skillhub" && source.kind === "skillhub",
  );
  const savedCommunity = context.sources.find(
    (source) => source.id === "community" && source.kind === "skills",
  );
  const savedClawHub = context.sources.find(
    (source) => source.id === "clawhub" && source.kind === "clawhub",
  );

  const descriptors: Array<MarketplaceSourceDescriptor> = [
    {
      id: "skillhub",
      label: "Tencent SkillHub",
      kind: "skillhub",
      builtIn: true,
      enabled: savedSkillHub?.enabled ?? true,
      defaultPropagation: "trusted-all",
      locator: normalizeBaseUrl(savedSkillHub?.registry, DEFAULT_SKILLHUB_BASE_URL),
      capabilities: {
        search: true,
        browse: true,
        evaluation: true,
        removable: false,
      },
    },
    {
      id: "skills-sh",
      label: "skills.sh",
      kind: "skills",
      builtIn: true,
      enabled: savedCommunity?.enabled ?? true,
      defaultPropagation: "trusted-all",
      locator: DEFAULT_SKILLS_SH_BASE_URL,
      capabilities: {
        search: true,
        browse: true,
        evaluation: false,
        removable: false,
      },
    },
    {
      id: "clawhub",
      label: "ClawHub",
      kind: "clawhub",
      builtIn: true,
      enabled: savedClawHub?.enabled ?? true,
      defaultPropagation: "trusted-all",
      locator: normalizeBaseUrl(savedClawHub?.registry, DEFAULT_CLAWHUB_BASE_URL),
      capabilities: {
        search: true,
        browse: true,
        evaluation: true,
        removable: false,
      },
    },
  ];

  if (context.meituanIntegrationEnabled === true) {
    const meituanSources = context.sources.filter((source) => source.kind === "mtskills");
    for (const source of meituanSources) {
      const locator = readOptionalTrimmedString(source.registry);
      descriptors.push({
        id: source.id,
        label: source.label,
        kind: "mtskills",
        builtIn: source.id === "meituan",
        enabled: source.enabled,
        defaultPropagation: "local-only",
        ...(locator !== undefined ? { locator } : {}),
        capabilities: {
          search: true,
          browse: false,
          evaluation: false,
          removable: false,
        },
      });
    }
  }

  for (const source of context.sources) {
    if (source.kind !== "git" && source.kind !== "marketplace") continue;
    const locator = readOptionalTrimmedString(source.registry);
    descriptors.push({
      id: source.id,
      label: source.label,
      kind: source.kind,
      builtIn: false,
      enabled: source.enabled,
      defaultPropagation: "local-only",
      ...(locator !== undefined ? { locator } : {}),
      capabilities: {
        search: true,
        browse: true,
        evaluation: false,
        removable: true,
      },
    });
  }

  return descriptors;
}

export interface AdapterSearchOutput {
  readonly items: ReadonlyArray<MarketplaceSkillSummary>;
  readonly hasMore: boolean;
  readonly warning?: MarketplaceSourceWarning;
}

export interface SearchMarketplaceSourceInput {
  readonly descriptor: MarketplaceSourceDescriptor;
  readonly configuredSource?: SkillSource | undefined;
  readonly query: string;
  readonly sort: MarketplaceSort;
  readonly verifiedOnly: boolean;
  readonly page: number;
  readonly pageSize: number;
  readonly meituanIntegrationEnabled: boolean;
  readonly stateDir: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly packages: SkillPackages.SkillPackages["Service"];
  readonly customCatalogCache: CustomCatalogCache;
  readonly fetch?: SkillMarketplaceArchive.MarketplaceFetchFn | undefined;
}

function warningFromError(
  descriptor: MarketplaceSourceDescriptor,
  error: SkillManagerError,
): MarketplaceSourceWarning {
  return {
    sourceId: descriptor.id,
    sourceLabel: descriptor.label,
    reason: error.reason,
    message: error.diagnostics ?? skillFailureMessage(error.reason),
  };
}

function mapSkillHubItem(
  raw: unknown,
  descriptor: MarketplaceSourceDescriptor,
  baseUrl: string,
): MarketplaceSkillSummary | null {
  if (!isPlainRecord(raw)) return null;
  const slug = readOptionalTrimmedString(raw.slug) ?? readOptionalTrimmedString(raw.id);
  if (slug === undefined || slug.startsWith("-") || CONTROL_CHAR_PATTERN.test(slug)) {
    return null;
  }
  const name =
    readOptionalTrimmedString(raw.name) ?? readOptionalTrimmedString(raw.displayName) ?? slug;
  const description = readStringOrEmpty(raw.description);
  const descriptionZh =
    readOptionalTrimmedString(raw.description_zh) ?? readOptionalTrimmedString(raw.descriptionZh);
  const owner = isPlainRecord(raw.owner) ? raw.owner : undefined;
  const author =
    readOptionalTrimmedString(raw.ownerName) ??
    readOptionalTrimmedString(raw.owner_name) ??
    readOptionalTrimmedString(raw.publisher) ??
    readOptionalTrimmedString(raw.author) ??
    readOptionalTrimmedString(owner?.name) ??
    readOptionalTrimmedString(owner?.handle);
  const version =
    readOptionalTrimmedString(raw.version) ??
    readOptionalTrimmedString(raw.latestVersion) ??
    readOptionalTrimmedString(raw.latest_version);
  const verified = readOptionalBoolean(raw.verified) ?? readOptionalBoolean(raw.is_verified);
  const category = readOptionalTrimmedString(raw.category);
  const tags = readStringArray(raw.tags);
  const popularity = buildPopularity({
    downloads: raw.downloads,
    stars: raw.stars,
    installs: raw.installs,
    score: raw.score,
  });
  const homepageUrl =
    toSafeHttpUrl(raw.homepage) ??
    toSafeHttpUrl(raw.upstream_url) ??
    toSafeHttpUrl(raw.upstreamUrl) ??
    toSafeHttpUrl(raw.homepage_url);
  const updatedAt = toIsoDateTime(raw.updated_at ?? raw.updatedAt);

  return {
    sourceId: descriptor.id,
    sourceKind: "skillhub",
    sourceLabel: descriptor.label,
    ref: {
      kind: "skillhub",
      sourceId: descriptor.id,
      locator: slug,
      requestedSkill: slug,
      registry: baseUrl,
    },
    slug,
    name,
    description,
    ...(descriptionZh !== undefined ? { descriptionZh } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(verified !== undefined ? { verified } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(popularity !== undefined ? { popularity } : {}),
    ...(homepageUrl !== undefined ? { homepageUrl } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    defaultPropagation: "trusted-all",
  };
}

const searchSkillHub = Effect.fn("SkillMarketplaceAdapters.searchSkillHub")(function* (
  input: SearchMarketplaceSourceInput,
) {
  const baseUrl = normalizeBaseUrl(input.descriptor.locator, DEFAULT_SKILLHUB_BASE_URL);
  const allowHttp = SkillMarketplaceArchive.isLocalLoopbackHttpUrl(baseUrl);
  const headers = skillHubHeaders(input.environment);
  const isTopBrowse = input.query.length === 0 && input.page === 1 && input.sort !== "recent";
  const url = isTopBrowse
    ? `${baseUrl}/api/skills/top`
    : `${baseUrl}/api/skills?keyword=${encodeURIComponent(input.query)}&sortBy=${input.sort === "recent" ? "updated_at" : "downloads"}&order=desc&page=${input.page}&pageSize=${input.pageSize}`;

  const raw = yield* SkillMarketplaceArchive.fetchBoundedJson(url, {
    headers,
    allowHttp,
    operation: "search",
    fetch: input.fetch,
  });
  if (!isPlainRecord(raw)) {
    return yield* new SkillManagerError({
      operation: "search",
      reason: "invalid-package",
      diagnostics: "SkillHub returned an unexpected response payload.",
    });
  }
  if (typeof raw.code === "number" && raw.code !== 0) {
    const apiMessage = readOptionalTrimmedString(raw.message);
    return yield* new SkillManagerError({
      operation: "search",
      reason: "network",
      diagnostics: apiMessage
        ? `SkillHub error (code ${raw.code}): ${sanitizeFailureText(apiMessage, 500)}`
        : `SkillHub returned error code ${raw.code}.`,
    });
  }

  const data = isPlainRecord(raw.data) ? raw.data : raw;
  const rawSkills = Array.isArray(data.skills)
    ? data.skills
    : Array.isArray(raw.data)
      ? raw.data
      : Array.isArray(data.items)
        ? data.items
        : [];
  const mapped = rawSkills
    .map((entry) => mapSkillHubItem(entry, input.descriptor, baseUrl))
    .filter((entry): entry is MarketplaceSkillSummary => entry !== null);
  const deduped = dedupeMarketplaceItems(mapped);
  const filtered = input.verifiedOnly
    ? deduped.filter((entry) => entry.verified === true)
    : deduped;

  if (isTopBrowse) {
    return {
      items: filtered.slice(0, input.pageSize),
      hasMore: filtered.length > input.pageSize,
    } satisfies AdapterSearchOutput;
  }

  const explicitHasMore = readOptionalBoolean(data.hasMore);
  const total = readNonNegativeInt(data.total);
  const hasMore =
    explicitHasMore !== undefined
      ? explicitHasMore
      : total !== undefined
        ? input.page * input.pageSize < total
        : rawSkills.length >= input.pageSize;

  return {
    items: filtered.slice(0, input.pageSize),
    hasMore,
  } satisfies AdapterSearchOutput;
});

function mapSkillsShItem(
  raw: unknown,
  descriptor: MarketplaceSourceDescriptor,
): MarketplaceSkillSummary | null {
  if (!isPlainRecord(raw)) return null;
  const source = readOptionalTrimmedString(raw.source);
  const skillId =
    readOptionalTrimmedString(raw.skillId) ??
    readOptionalTrimmedString(raw.skill_id) ??
    readOptionalTrimmedString(raw.slug) ??
    readOptionalTrimmedString(raw.name);
  if (
    source === undefined ||
    skillId === undefined ||
    source.startsWith("-") ||
    skillId.startsWith("-") ||
    CONTROL_CHAR_PATTERN.test(source) ||
    CONTROL_CHAR_PATTERN.test(skillId)
  ) {
    return null;
  }
  const name = readOptionalTrimmedString(raw.name) ?? skillId;
  const description = readStringOrEmpty(raw.description);
  const verified = readOptionalBoolean(raw.verified);
  const author =
    readOptionalTrimmedString(raw.author) ??
    (source.includes("/") ? readOptionalTrimmedString(source.split("/")[0]) : undefined);
  const popularity = buildPopularity({ installs: raw.installs, downloads: raw.downloads });
  const rawId = readOptionalTrimmedString(raw.id);
  const homepageUrl =
    rawId !== undefined && !CONTROL_CHAR_PATTERN.test(rawId)
      ? toSafeHttpUrl(`https://skills.sh/${rawId.replace(/^\/+/, "")}`)
      : toSafeHttpUrl(raw.homepageUrl ?? raw.homepage ?? raw.url);
  const updatedAt = toIsoDateTime(raw.updatedAt ?? raw.updated_at);

  return {
    sourceId: descriptor.id,
    sourceKind: "skills",
    sourceLabel: descriptor.label,
    ref: {
      kind: "skills",
      sourceId: "community",
      locator: source,
      requestedSkill: skillId,
    },
    slug: skillId,
    name,
    description,
    ...(author !== undefined ? { author } : {}),
    ...(verified !== undefined ? { verified } : {}),
    ...(popularity !== undefined ? { popularity } : {}),
    ...(homepageUrl !== undefined ? { homepageUrl } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    defaultPropagation: "trusted-all",
  };
}

const searchSkillsSh = Effect.fn("SkillMarketplaceAdapters.searchSkillsSh")(function* (
  input: SearchMarketplaceSourceInput,
) {
  const baseUrl = normalizeBaseUrl(input.descriptor.locator, DEFAULT_SKILLS_SH_BASE_URL);
  const allowHttp = SkillMarketplaceArchive.isLocalLoopbackHttpUrl(baseUrl);
  const effectiveQuery = input.query.length >= 2 ? input.query : "agent";
  const offset = (input.page - 1) * input.pageSize;
  const limit = Math.min(100, offset + input.pageSize + 1);
  const url = `${baseUrl}/api/search?q=${encodeURIComponent(effectiveQuery)}&limit=${limit}`;

  const raw = yield* SkillMarketplaceArchive.fetchBoundedJson(url, {
    allowHttp,
    operation: "search",
    fetch: input.fetch,
  });
  const rawList = Array.isArray(raw)
    ? raw
    : isPlainRecord(raw)
      ? Array.isArray(raw.skills)
        ? raw.skills
        : Array.isArray(raw.results)
          ? raw.results
          : Array.isArray(raw.items)
            ? raw.items
            : []
      : [];
  const mapped = rawList
    .map((entry) => mapSkillsShItem(entry, input.descriptor))
    .filter((entry): entry is MarketplaceSkillSummary => entry !== null);
  const filtered = input.verifiedOnly ? mapped.filter((entry) => entry.verified === true) : mapped;
  return {
    items: filtered.slice(offset, offset + input.pageSize),
    hasMore: filtered.length > offset + input.pageSize,
  } satisfies AdapterSearchOutput;
});

function extractClawHubSlugAndOwner(raw: Record<string, unknown>): {
  readonly slug: string | undefined;
  readonly ownerFromRef: string | undefined;
} {
  const directSlug = readOptionalTrimmedString(raw.slug);
  const install = isPlainRecord(raw.install) ? raw.install : undefined;
  const installRef = readOptionalTrimmedString(install?.reference);
  let refOwner: string | undefined;
  let refSlug: string | undefined;
  if (installRef !== undefined) {
    const parts = installRef.split("/").filter((part) => part.length > 0);
    if (parts.length === 2) {
      refOwner = parts[0];
      refSlug = parts[1];
    } else if (parts.length === 1) {
      refSlug = parts[0];
    }
  }
  const slug = directSlug ?? refSlug ?? readOptionalTrimmedString(raw.id);
  return { slug, ownerFromRef: refOwner };
}

function mapClawHubItem(
  raw: unknown,
  descriptor: MarketplaceSourceDescriptor,
  baseUrl: string,
): MarketplaceSkillSummary | null {
  if (!isPlainRecord(raw)) return null;
  const { slug, ownerFromRef } = extractClawHubSlugAndOwner(raw);
  if (slug === undefined || slug.startsWith("-") || CONTROL_CHAR_PATTERN.test(slug)) {
    return null;
  }
  const native = isPlainRecord(raw.native) ? raw.native : undefined;
  const nativeOwner = isPlainRecord(native?.owner) ? native.owner : undefined;
  const owner = isPlainRecord(raw.owner) ? raw.owner : undefined;
  const stats = isPlainRecord(raw.stats) ? raw.stats : undefined;
  const latestVersionObj = isPlainRecord(raw.latestVersion) ? raw.latestVersion : undefined;

  const name =
    readOptionalTrimmedString(raw.displayName) ??
    readOptionalTrimmedString(raw.display_name) ??
    readOptionalTrimmedString(raw.name) ??
    slug;
  const description = readStringOrEmpty(raw.summary ?? raw.description);
  const author =
    readOptionalTrimmedString(nativeOwner?.handle) ??
    readOptionalTrimmedString(owner?.handle) ??
    readOptionalTrimmedString(raw.ownerHandle) ??
    readOptionalTrimmedString(raw.owner_handle) ??
    readOptionalTrimmedString(raw.author) ??
    ownerFromRef;
  const version =
    readOptionalTrimmedString(latestVersionObj?.version) ??
    readOptionalTrimmedString(raw.latestVersion) ??
    readOptionalTrimmedString(raw.version);
  const verified = readOptionalBoolean(raw.verified);
  const categories = readStringArray(raw.categories);
  const topics = readStringArray(raw.topics);
  const directTags = readStringArray(raw.tags);
  const combinedTags = Array.from(
    new Set([...(directTags ?? []), ...(topics ?? []), ...(categories ?? [])]),
  ).slice(0, 32);
  const category = readOptionalTrimmedString(raw.category) ?? categories?.[0];
  const popularity = buildPopularity({
    downloads: raw.downloads ?? stats?.downloads,
    stars: raw.stars ?? stats?.stars,
    installs: raw.installs ?? stats?.installsAllTime ?? stats?.installsCurrent ?? stats?.installs,
    score: raw.score,
  });
  const homepageUrl =
    toSafeHttpUrl(raw.homepageUrl ?? raw.homepage) ??
    toSafeHttpUrl(`${baseUrl}/skills/${encodeURIComponent(slug)}`);
  const updatedAt = toIsoDateTime(raw.updatedAt ?? raw.updated_at);

  return {
    sourceId: descriptor.id,
    sourceKind: "clawhub",
    sourceLabel: descriptor.label,
    ref: {
      kind: "clawhub",
      sourceId: descriptor.id,
      locator: slug,
      requestedSkill: slug,
      registry: baseUrl,
    },
    slug,
    name,
    description,
    ...(author !== undefined ? { author } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(verified !== undefined ? { verified } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(combinedTags.length > 0 ? { tags: combinedTags } : {}),
    ...(popularity !== undefined ? { popularity } : {}),
    ...(homepageUrl !== undefined ? { homepageUrl } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    defaultPropagation: "trusted-all",
  };
}

const searchClawHub = Effect.fn("SkillMarketplaceAdapters.searchClawHub")(function* (
  input: SearchMarketplaceSourceInput,
) {
  const baseUrl = normalizeBaseUrl(input.descriptor.locator, DEFAULT_CLAWHUB_BASE_URL);
  const allowHttp = SkillMarketplaceArchive.isLocalLoopbackHttpUrl(baseUrl);
  const headers = clawHubHeaders(input.environment);
  const offset = (input.page - 1) * input.pageSize;
  const requestLimit =
    input.page === 1 ? input.pageSize : Math.min(100, offset + input.pageSize + 1);
  const isSearch = input.query.length > 0;
  const url = isSearch
    ? `${baseUrl}/api/v1/search?q=${encodeURIComponent(input.query)}&limit=${requestLimit}&nonSuspiciousOnly=true`
    : `${baseUrl}/api/v1/skills?limit=${requestLimit}&sort=${input.sort === "recent" ? "updated" : "downloads"}`;

  const raw = yield* SkillMarketplaceArchive.fetchBoundedJson(url, {
    headers,
    allowHttp,
    operation: "search",
    fetch: input.fetch,
  });

  const record = isPlainRecord(raw) ? raw : undefined;
  const rawList = Array.isArray(raw)
    ? raw
    : record === undefined
      ? []
      : isSearch
        ? Array.isArray(record.results)
          ? record.results
          : Array.isArray(record.items)
            ? record.items
            : []
        : Array.isArray(record.items)
          ? record.items
          : Array.isArray(record.skills)
            ? record.skills
            : [];

  const mapped = rawList
    .map((entry) => mapClawHubItem(entry, input.descriptor, baseUrl))
    .filter((entry): entry is MarketplaceSkillSummary => entry !== null);
  const filtered = input.verifiedOnly ? mapped.filter((entry) => entry.verified === true) : mapped;

  const pageItems =
    input.page === 1
      ? filtered.slice(0, input.pageSize)
      : filtered.slice(offset, offset + input.pageSize);
  const nextCursor = readOptionalTrimmedString(record?.nextCursor);
  const hasMore =
    input.page === 1
      ? nextCursor !== undefined || filtered.length > input.pageSize
      : filtered.length > offset + input.pageSize;

  return {
    items: pageItems,
    hasMore,
  } satisfies AdapterSearchOutput;
});

function classifyMtskillsFailure(diagnostic: string): SkillFailureReason {
  if (/unauthori[sz]ed|authentication|login|sso|token|\b401\b|\b403\b/i.test(diagnostic)) {
    return "authentication";
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network|fetch failed|timed out/i.test(diagnostic)) {
    return "network";
  }
  return "installer-failed";
}

function mapMtskillsItem(
  raw: unknown,
  descriptor: MarketplaceSourceDescriptor,
  source: SkillSource,
): MarketplaceSkillSummary | null {
  if (!isPlainRecord(raw)) return null;
  const numericId =
    typeof raw.id === "number" && Number.isInteger(raw.id) && raw.id >= 0
      ? String(raw.id)
      : typeof raw.id === "string" && /^\d+$/.test(raw.id.trim())
        ? raw.id.trim()
        : undefined;
  const explicitLocator =
    readOptionalTrimmedString(raw.locator) ??
    readOptionalTrimmedString(raw.package) ??
    readOptionalTrimmedString(raw.repo);
  const slug =
    readOptionalTrimmedString(raw.slug) ??
    readOptionalTrimmedString(raw.name) ??
    numericId ??
    explicitLocator;
  if (slug === undefined || slug.startsWith("-") || CONTROL_CHAR_PATTERN.test(slug)) {
    return null;
  }

  let locator: string;
  let requestedSkill: string;
  if (explicitLocator !== undefined) {
    locator = explicitLocator;
    requestedSkill =
      readOptionalTrimmedString(raw.requestedSkill) ??
      readOptionalTrimmedString(raw.skill) ??
      readOptionalTrimmedString(raw.slug) ??
      readOptionalTrimmedString(raw.name) ??
      "";
  } else if (numericId !== undefined) {
    locator = "mt";
    requestedSkill = numericId;
  } else {
    locator = slug;
    requestedSkill = slug;
  }

  if (
    locator.startsWith("-") ||
    requestedSkill.startsWith("-") ||
    CONTROL_CHAR_PATTERN.test(locator) ||
    CONTROL_CHAR_PATTERN.test(requestedSkill)
  ) {
    return null;
  }

  const name = readOptionalTrimmedString(raw.name) ?? readOptionalTrimmedString(raw.title) ?? slug;
  const description = readStringOrEmpty(raw.description ?? raw.summary);
  const author =
    readOptionalTrimmedString(raw.author) ??
    readOptionalTrimmedString(raw.owner) ??
    readOptionalTrimmedString(raw.creator);
  const version = readOptionalTrimmedString(raw.version);
  const verified = readOptionalBoolean(raw.verified);
  const tags = readStringArray(raw.tags);
  const category = readOptionalTrimmedString(raw.category);
  const popularity = buildPopularity({
    downloads: raw.downloads,
    installs: raw.installs,
    stars: raw.stars,
    score: raw.score,
  });
  const homepageUrl = toSafeHttpUrl(raw.homepage ?? raw.homepageUrl ?? raw.url);
  const updatedAt = toIsoDateTime(raw.updatedAt ?? raw.updated_at);
  const registry = readOptionalTrimmedString(source.registry);

  return {
    sourceId: descriptor.id,
    sourceKind: "mtskills",
    sourceLabel: descriptor.label,
    ref: {
      kind: "mtskills",
      sourceId: source.id,
      locator,
      requestedSkill,
      ...(registry !== undefined ? { registry } : {}),
    },
    slug,
    name,
    description,
    ...(author !== undefined ? { author } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(verified !== undefined ? { verified } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(popularity !== undefined ? { popularity } : {}),
    ...(homepageUrl !== undefined ? { homepageUrl } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    defaultPropagation: "local-only",
  };
}

const searchMtskills = Effect.fn("SkillMarketplaceAdapters.searchMtskills")(function* (
  input: SearchMarketplaceSourceInput,
) {
  if (input.meituanIntegrationEnabled !== true) {
    return { items: [], hasMore: false } satisfies AdapterSearchOutput;
  }
  const source = input.configuredSource;
  if (source === undefined || !source.enabled) {
    return {
      items: [],
      hasMore: false,
      warning: {
        sourceId: input.descriptor.id,
        sourceLabel: input.descriptor.label,
        reason: "source-disabled",
        message: skillFailureMessage("source-disabled"),
      },
    } satisfies AdapterSearchOutput;
  }
  if (input.query.length === 0) {
    return { items: [], hasMore: false } satisfies AdapterSearchOutput;
  }
  if (input.query.startsWith("-") || CONTROL_CHAR_PATTERN.test(input.query)) {
    return {
      items: [],
      hasMore: false,
      warning: {
        sourceId: input.descriptor.id,
        sourceLabel: input.descriptor.label,
        reason: "invalid-package",
        message: "Search query for mtskills cannot start with '-' or contain control characters.",
      },
    } satisfies AdapterSearchOutput;
  }

  const executable = source.executable.trim() || "mtskills";
  if (executable.startsWith("-") || CONTROL_CHAR_PATTERN.test(executable)) {
    return {
      items: [],
      hasMore: false,
      warning: {
        sourceId: input.descriptor.id,
        sourceLabel: input.descriptor.label,
        reason: "invalid-package",
        message: "Configured mtskills executable is invalid.",
      },
    } satisfies AdapterSearchOutput;
  }

  const env: NodeJS.ProcessEnv = {
    ...input.environment,
    DISABLE_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
    CI: "1",
    ...(source.registry ? { npm_config_registry: source.registry } : {}),
  };
  const args = ["search", input.query, "--json"];
  const resolved = yield* resolveSpawnCommand(executable, args, { env });
  const result = yield* spawnAndCollect(
    executable,
    ChildProcess.make(resolved.command, resolved.args, {
      env,
      shell: resolved.shell,
    }),
  ).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
    Effect.timeoutOrElse({
      duration: Duration.millis(SkillMarketplaceArchive.MARKETPLACE_HTTP_TIMEOUT_MS),
      orElse: () =>
        Effect.fail(
          new SkillManagerError({
            operation: "search",
            reason: "network",
            diagnostics: `mtskills search timed out after ${SkillMarketplaceArchive.MARKETPLACE_HTTP_TIMEOUT_MS}ms.`,
          }),
        ),
    }),
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({
            operation: "search",
            reason: isCommandMissingCause(cause) ? "installer-missing" : "installer-failed",
            diagnostics: sanitizeFailureText(
              NodeUtil.stripVTControlCharacters(
                cause instanceof Error ? cause.message : String(cause),
              ),
              1000,
            ),
            cause,
          }),
    ),
  );

  if (result.code !== 0) {
    const diagnostic = `${result.stderr} ${result.stdout}`;
    return yield* new SkillManagerError({
      operation: "search",
      reason: classifyMtskillsFailure(diagnostic),
      diagnostics:
        `mtskills search exited with code ${result.code}. ${sanitizeFailureText(NodeUtil.stripVTControlCharacters(diagnostic), 1000)}`.trim(),
    });
  }

  const rawJson = yield* decodeUnknownJson(result.stdout.trim()).pipe(
    Effect.mapError(
      (cause) =>
        new SkillManagerError({
          operation: "search",
          reason: "invalid-package",
          diagnostics: "mtskills search did not return valid JSON.",
          cause,
        }),
    ),
  );

  const extractList = (value: unknown): ReadonlyArray<unknown> => {
    if (Array.isArray(value)) return value;
    if (!isPlainRecord(value)) return [];
    if (Array.isArray(value.items)) return value.items;
    if (Array.isArray(value.skills)) return value.skills;
    if (Array.isArray(value.data)) return value.data;
    if (isPlainRecord(value.data)) {
      if (Array.isArray(value.data.items)) return value.data.items;
      if (Array.isArray(value.data.skills)) return value.data.skills;
    }
    return [];
  };

  const mapped = extractList(rawJson)
    .map((entry) => mapMtskillsItem(entry, input.descriptor, source))
    .filter((entry): entry is MarketplaceSkillSummary => entry !== null);
  const filtered = input.verifiedOnly ? mapped.filter((entry) => entry.verified === true) : mapped;
  const offset = (input.page - 1) * input.pageSize;
  return {
    items: filtered.slice(offset, offset + input.pageSize),
    hasMore: filtered.length > offset + input.pageSize,
  } satisfies AdapterSearchOutput;
});

const scanClonedGitRepoSkills = Effect.fn("SkillMarketplaceAdapters.scanClonedGitRepoSkills")(
  function* (input: {
    readonly repoReal: string;
    readonly source: SkillSource;
    readonly registry: string;
    readonly packages: SkillPackages.SkillPackages["Service"];
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const inside = (root: string, target: string) =>
      target === root || target.startsWith(root + path.sep);

    const manifestFile = path.join(input.repoReal, ".claude-plugin", "marketplace.json");
    if (yield* fs.exists(manifestFile)) {
      const manifestReal = yield* fs.realPath(manifestFile);
      if (!inside(input.repoReal, manifestReal)) {
        return yield* new SkillManagerError({
          operation: "search",
          reason: "invalid-package",
          diagnostics: "Marketplace manifest path escaped repository root.",
        });
      }
      const stat = yield* fs.stat(manifestReal);
      if (
        stat.type !== "File" ||
        Number(stat.size) > SkillMarketplaceArchive.MARKETPLACE_MAX_JSON_BYTES
      ) {
        return yield* new SkillManagerError({
          operation: "search",
          reason: "invalid-package",
          diagnostics: "Marketplace manifest file is invalid or too large.",
        });
      }
      const text = yield* fs.readFileString(manifestReal);
      const rawJson = yield* decodeUnknownJson(text).pipe(
        Effect.mapError(
          (cause) =>
            new SkillManagerError({
              operation: "search",
              reason: "invalid-package",
              diagnostics: "Marketplace manifest was not valid JSON.",
              cause,
            }),
        ),
      );
      const manifest = yield* SkillMarketplaceArchive.parseClaudeMarketplaceManifest(
        rawJson,
        input.registry,
      );
      return manifest.entries.map((entry): CustomCatalogEntry => {
        const refKind: SkillSourceRef["kind"] =
          input.source.kind === "git" && entry.source.kind !== "relative"
            ? "marketplace"
            : input.source.kind;
        return {
          slug: entry.name,
          name: entry.name,
          description: entry.description,
          ref: {
            kind: refKind,
            sourceId: input.source.id,
            locator: input.registry,
            requestedSkill: entry.name,
            registry: input.registry,
          },
          ...(entry.author !== undefined ? { author: entry.author } : {}),
          ...(entry.version !== undefined ? { version: entry.version } : {}),
          ...(entry.category !== undefined ? { category: entry.category } : {}),
          ...(entry.tags !== undefined ? { tags: entry.tags } : {}),
        };
      });
    }

    const entries: Array<CustomCatalogEntry> = [];
    const seenNames = new Set<string>();
    const visited = new Set<string>();
    // Recursion stays untraced under scanClonedGitRepoSkills to avoid per-directory spans.
    const walk = Effect.fnUntraced(function* (
      directory: string,
      depth: number,
    ): Effect.fn.Return<void, SkillManagerError | import("effect/PlatformError").PlatformError> {
      const real = yield* fs.realPath(directory);
      if (!inside(input.repoReal, real) || visited.has(real) || visited.size >= 2000 || depth > 6) {
        return;
      }
      visited.add(real);
      const dirEntries = yield* fs.readDirectory(directory);
      if (dirEntries.includes("SKILL.md")) {
        const meta = yield* input.packages.metadata(directory).pipe(Effect.result);
        if (meta._tag === "Success" && !seenNames.has(meta.success.name)) {
          seenNames.add(meta.success.name);
          entries.push({
            slug: meta.success.name,
            name: meta.success.name,
            description: meta.success.description,
            ref: {
              kind: input.source.kind,
              sourceId: input.source.id,
              locator: input.registry,
              requestedSkill: meta.success.name,
              registry: input.registry,
            },
          });
        }
      }
      for (const name of dirEntries.toSorted()) {
        if (name === ".git" || name === "node_modules") continue;
        const child = path.join(directory, name);
        const info = yield* fs.lstat(child).pipe(Effect.option);
        if (info._tag === "Some" && info.value.type === "Directory") {
          yield* walk(child, depth + 1);
        }
      }
    });
    yield* walk(input.repoReal, 0);
    return entries;
  },
);

const loadCustomCatalog = Effect.fn("SkillMarketplaceAdapters.loadCustomCatalog")(function* (
  input: SearchMarketplaceSourceInput,
  source: SkillSource,
  registry: string,
) {
  const cacheKey = `${source.kind}\0${source.id}\0${registry}`;
  const cached = yield* input.customCatalogCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  let loaded: ReadonlyArray<CustomCatalogEntry>;
  if (source.kind === "marketplace" && SkillMarketplaceArchive.isJsonManifestUrl(registry)) {
    const raw = yield* SkillMarketplaceArchive.fetchBoundedJson(registry, {
      allowHttp: SkillMarketplaceArchive.isLocalLoopbackHttpUrl(registry),
      maxBytes: SkillMarketplaceArchive.MARKETPLACE_MAX_JSON_BYTES,
      operation: "search",
      fetch: input.fetch,
    });
    const manifest = yield* SkillMarketplaceArchive.parseClaudeMarketplaceManifest(raw, registry);
    loaded = manifest.entries.map((entry) => ({
      slug: entry.name,
      name: entry.name,
      description: entry.description,
      ref: {
        kind: "marketplace",
        sourceId: source.id,
        locator: registry,
        requestedSkill: entry.name,
        registry,
      },
      ...(entry.author !== undefined ? { author: entry.author } : {}),
      ...(entry.version !== undefined ? { version: entry.version } : {}),
      ...(entry.category !== undefined ? { category: entry.category } : {}),
      ...(entry.tags !== undefined ? { tags: entry.tags } : {}),
    }));
  } else {
    const parsedGit = splitGitLocatorRef(registry);
    if (parsedGit === null) {
      return yield* new SkillManagerError({
        operation: "search",
        reason: "invalid-package",
        diagnostics: "Custom Git source registry must be a valid repository URL or url#ref.",
      });
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const stagingDir = path.join(
      input.stateDir,
      "skills",
      "staging",
      `marketplace-catalog-${yield* random.uuidV4().pipe(Effect.orDie)}`,
    );
    const repoDir = path.join(stagingDir, "repo");
    loaded = yield* Effect.gen(function* () {
      yield* fs.makeDirectory(stagingDir, { recursive: true });
      yield* SkillMarketplaceArchive.cloneGitRepositorySafe({
        url: parsedGit.url,
        destination: repoDir,
        ref: parsedGit.ref,
        spawner: input.spawner,
        environment: input.environment,
      });
      const repoReal = yield* fs.realPath(repoDir);
      return yield* scanClonedGitRepoSkills({
        repoReal,
        source,
        registry,
        packages: input.packages,
      });
    }).pipe(
      Effect.ensuring(fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)),
      Effect.mapError((cause) =>
        isSkillManagerError(cause)
          ? cause
          : new SkillManagerError({ operation: "search", reason: "io", cause }),
      ),
    );
  }

  yield* input.customCatalogCache.set(cacheKey, loaded);
  return loaded;
});

const searchCustomGitOrMarketplace = Effect.fn(
  "SkillMarketplaceAdapters.searchCustomGitOrMarketplace",
)(function* (input: SearchMarketplaceSourceInput) {
  const source = input.configuredSource;
  if (source === undefined || !source.enabled) {
    return {
      items: [],
      hasMore: false,
      warning: {
        sourceId: input.descriptor.id,
        sourceLabel: input.descriptor.label,
        reason: "source-disabled",
        message: skillFailureMessage("source-disabled"),
      },
    } satisfies AdapterSearchOutput;
  }
  const registry = source.registry.trim();
  if (registry.length === 0) {
    return yield* new SkillManagerError({
      operation: "search",
      reason: "invalid-package",
      diagnostics: `Custom ${source.kind} source "${source.label}" has no registry URL configured.`,
    });
  }

  const entries = yield* loadCustomCatalog(input, source, registry);
  const needle = input.query.toLowerCase();
  const matched = entries.filter((entry) => {
    if (input.verifiedOnly) return false;
    if (needle.length === 0) return true;
    return (
      entry.name.toLowerCase().includes(needle) ||
      entry.slug.toLowerCase().includes(needle) ||
      entry.description.toLowerCase().includes(needle) ||
      (entry.category?.toLowerCase().includes(needle) ?? false) ||
      (entry.author?.toLowerCase().includes(needle) ?? false) ||
      (entry.tags?.some((tag) => tag.toLowerCase().includes(needle)) ?? false)
    );
  });

  const mapped: ReadonlyArray<MarketplaceSkillSummary> = matched.map((entry) => ({
    sourceId: input.descriptor.id,
    sourceKind: source.kind === "marketplace" ? "marketplace" : "git",
    sourceLabel: input.descriptor.label,
    ref: entry.ref,
    slug: entry.slug,
    name: entry.name,
    description: entry.description,
    ...(entry.author !== undefined ? { author: entry.author } : {}),
    ...(entry.version !== undefined ? { version: entry.version } : {}),
    ...(entry.category !== undefined ? { category: entry.category } : {}),
    ...(entry.tags !== undefined ? { tags: entry.tags } : {}),
    ...(entry.updatedAt !== undefined ? { updatedAt: entry.updatedAt } : {}),
    defaultPropagation: defaultMarketplacePropagationForKind(source.kind),
  }));

  const offset = (input.page - 1) * input.pageSize;
  return {
    items: mapped.slice(offset, offset + input.pageSize),
    hasMore: mapped.length > offset + input.pageSize,
  } satisfies AdapterSearchOutput;
});

export const searchMarketplaceSource = Effect.fn(
  "SkillMarketplaceAdapters.searchMarketplaceSource",
)(function* (
  input: SearchMarketplaceSourceInput,
): Effect.fn.Return<
  AdapterSearchOutput,
  never,
  FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
> {
  const run = (() => {
    switch (input.descriptor.kind) {
      case "skillhub":
        return searchSkillHub(input);
      case "skills":
        return searchSkillsSh(input);
      case "clawhub":
        return searchClawHub(input);
      case "mtskills":
        return searchMtskills(input);
      case "git":
      case "marketplace":
        return searchCustomGitOrMarketplace(input);
    }
  })();

  return yield* run.pipe(
    Effect.catch((error) =>
      Effect.succeed({
        items: [],
        hasMore: false,
        warning: warningFromError(input.descriptor, error),
      } satisfies AdapterSearchOutput),
    ),
  );
});

function parseRiskVerdict(raw: unknown): MarketplaceSecurityEvaluation["verdict"] | undefined {
  const text = readOptionalTrimmedString(raw)?.toLowerCase();
  if (text === undefined) return undefined;
  if (
    text === "warning" ||
    text === "high" ||
    text === "critical" ||
    text === "malicious" ||
    text === "blocked" ||
    text === "dangerous" ||
    text === "unsafe"
  ) {
    return "warning";
  }
  if (text === "caution" || text === "medium" || text === "moderate" || text === "suspicious") {
    return "caution";
  }
  if (text === "safe" || text === "low" || text === "clean" || text === "pass" || text === "ok") {
    return "safe";
  }
  return undefined;
}

function readDimensionItemAverageScore(items: unknown): number | undefined {
  const values = Array.isArray(items)
    ? items
    : isPlainRecord(items)
      ? Object.values(items)
      : undefined;
  if (values === undefined) return undefined;
  const scores: Array<number> = [];
  for (const entry of values) {
    const score = isPlainRecord(entry) ? readFiniteNumber(entry.score) : readFiniteNumber(entry);
    if (score !== undefined) scores.push(score);
  }
  if (scores.length === 0) return undefined;
  return Number((scores.reduce((sum, score) => sum + score, 0) / scores.length).toFixed(2));
}

function parseSkillHubDimensions(raw: unknown): ReadonlyArray<MarketplaceEvaluationDimension> {
  const dimensions: Array<MarketplaceEvaluationDimension> = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isPlainRecord(item)) continue;
      const name =
        readOptionalTrimmedString(item.name) ??
        readOptionalTrimmedString(item.dimension) ??
        readOptionalTrimmedString(item.key);
      if (name === undefined) continue;
      const score = readFiniteNumber(item.score) ?? readDimensionItemAverageScore(item.items);
      const reason =
        readOptionalTrimmedString(item.userReason) ??
        readOptionalTrimmedString(item.user_reason) ??
        readOptionalTrimmedString(item.reason);
      dimensions.push({
        name,
        ...(score !== undefined ? { score } : {}),
        ...(reason !== undefined ? { reason } : {}),
      });
    }
    return dimensions;
  }
  if (isPlainRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      const name = key.trim();
      if (name.length === 0) continue;
      if (typeof value === "number" && Number.isFinite(value)) {
        dimensions.push({ name, score: value });
        continue;
      }
      if (!isPlainRecord(value)) continue;
      const score = readFiniteNumber(value.score) ?? readDimensionItemAverageScore(value.items);
      const reason =
        readOptionalTrimmedString(value.userReason) ??
        readOptionalTrimmedString(value.user_reason) ??
        readOptionalTrimmedString(value.reason);
      dimensions.push({
        name,
        ...(score !== undefined ? { score } : {}),
        ...(reason !== undefined ? { reason } : {}),
      });
    }
  }
  return dimensions;
}

export const fetchSkillHubEvaluation = Effect.fn(
  "SkillMarketplaceAdapters.fetchSkillHubEvaluation",
)(function* (input: {
  readonly slug: string;
  readonly baseUrl: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly fetch?: SkillMarketplaceArchive.MarketplaceFetchFn | undefined;
}): Effect.fn.Return<MarketplaceSecurityEvaluation | undefined> {
  if (!SAFE_SKILL_SLUG_PATTERN.test(input.slug)) return undefined;
  const baseUrl = normalizeBaseUrl(input.baseUrl, DEFAULT_SKILLHUB_BASE_URL);
  const allowHttp = SkillMarketplaceArchive.isLocalLoopbackHttpUrl(baseUrl);
  const url = `${baseUrl}/api/v1/skills/${encodeURIComponent(input.slug)}/evaluation`;

  const rawResult = yield* SkillMarketplaceArchive.fetchBoundedJson(url, {
    headers: skillHubHeaders(input.environment),
    allowHttp,
    operation: "preview",
    fetch: input.fetch,
  }).pipe(Effect.result);
  if (rawResult._tag === "Failure" || !isPlainRecord(rawResult.success)) {
    return undefined;
  }

  const root = rawResult.success;
  if (typeof root.code === "number" && root.code !== 0) {
    return undefined;
  }
  const data = isPlainRecord(root.data) ? root.data : root;
  const dimensions = parseSkillHubDimensions(data.dimensions);

  const explicitScore =
    readFiniteNumber(data.overallScore) ??
    readFiniteNumber(data.overall_score) ??
    readFiniteNumber(data.averageScore) ??
    readFiniteNumber(data.score);
  const scoredDimensions = dimensions
    .map((dimension) => dimension.score)
    .filter((score): score is number => score !== undefined);
  const computedScore =
    scoredDimensions.length > 0
      ? Number(
          (
            scoredDimensions.reduce((sum, score) => sum + score, 0) / scoredDimensions.length
          ).toFixed(2),
        )
      : undefined;
  const overallScore = explicitScore ?? computedScore;

  const flagsSet = new Set<string>(readStringArray(data.flags) ?? []);
  const rawReports = Array.isArray(data.securityReports)
    ? data.securityReports
    : Array.isArray(data.security_reports)
      ? data.security_reports
      : [];
  let reportSeverity: MarketplaceSecurityEvaluation["verdict"] | undefined;
  for (const report of rawReports) {
    if (!isPlainRecord(report)) continue;
    const parsedReportVerdict =
      parseRiskVerdict(report.riskLevel) ??
      parseRiskVerdict(report.risk_level) ??
      parseRiskVerdict(report.verdict) ??
      parseRiskVerdict(report.status);
    if (parsedReportVerdict === "warning") {
      reportSeverity = "warning";
    } else if (parsedReportVerdict === "caution" && reportSeverity !== "warning") {
      reportSeverity = "caution";
    }
    if (parsedReportVerdict === "warning" || parsedReportVerdict === "caution") {
      const flag =
        readOptionalTrimmedString(report.summary) ??
        readOptionalTrimmedString(report.message) ??
        readOptionalTrimmedString(report.scanner) ??
        readOptionalTrimmedString(report.name);
      if (flag !== undefined) flagsSet.add(flag);
    }
  }

  const explicitRiskVerdict =
    parseRiskVerdict(data.riskLevel) ??
    parseRiskVerdict(data.risk_level) ??
    parseRiskVerdict(data.verdict);
  const summary =
    readOptionalTrimmedString(data.userSummary) ??
    readOptionalTrimmedString(data.user_summary) ??
    readOptionalTrimmedString(data.summary) ??
    readOptionalTrimmedString(data.conclusion);
  const flags = Array.from(flagsSet).slice(0, 32);

  if (
    overallScore === undefined &&
    dimensions.length === 0 &&
    flags.length === 0 &&
    explicitRiskVerdict === undefined &&
    reportSeverity === undefined &&
    summary === undefined
  ) {
    return undefined;
  }

  const baseVerdict: MarketplaceSecurityEvaluation["verdict"] =
    reportSeverity === "warning" || explicitRiskVerdict === "warning"
      ? "warning"
      : reportSeverity === "caution" || explicitRiskVerdict === "caution"
        ? "caution"
        : overallScore !== undefined
          ? overallScore >= 4.0
            ? "safe"
            : overallScore >= 3.0
              ? "caution"
              : "warning"
          : (explicitRiskVerdict ?? "unknown");

  const trustScore = dimensions.find(
    (dimension) => dimension.name.toLowerCase() === "trust",
  )?.score;
  const verdict: MarketplaceSecurityEvaluation["verdict"] =
    trustScore !== undefined && trustScore < 3.0
      ? "warning"
      : trustScore !== undefined && trustScore < 4.0 && baseVerdict !== "warning"
        ? "caution"
        : baseVerdict;

  return {
    provider: "skillhub-trace",
    verdict,
    ...(overallScore !== undefined ? { overallScore } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(dimensions.length > 0 ? { dimensions } : {}),
    ...(flags.length > 0 ? { flags } : {}),
  } satisfies MarketplaceSecurityEvaluation;
});

export const fetchClawHubEvaluation = Effect.fn("SkillMarketplaceAdapters.fetchClawHubEvaluation")(
  function* (input: {
    readonly slug: string;
    readonly baseUrl: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly fetch?: SkillMarketplaceArchive.MarketplaceFetchFn | undefined;
  }): Effect.fn.Return<MarketplaceSecurityEvaluation | undefined> {
    if (!SAFE_SKILL_SLUG_PATTERN.test(input.slug)) return undefined;
    const baseUrl = normalizeBaseUrl(input.baseUrl, DEFAULT_CLAWHUB_BASE_URL);
    const allowHttp = SkillMarketplaceArchive.isLocalLoopbackHttpUrl(baseUrl);
    const url = `${baseUrl}/api/v1/skills/${encodeURIComponent(input.slug)}`;

    const rawResult = yield* SkillMarketplaceArchive.fetchBoundedJson(url, {
      headers: clawHubHeaders(input.environment),
      allowHttp,
      operation: "preview",
      fetch: input.fetch,
    }).pipe(Effect.result);
    if (rawResult._tag === "Failure" || !isPlainRecord(rawResult.success)) {
      return undefined;
    }

    const root = rawResult.success;
    const skillRecord = isPlainRecord(root.skill)
      ? root.skill
      : isPlainRecord(root.data)
        ? root.data
        : root;
    const moderation = isPlainRecord(root.moderation)
      ? root.moderation
      : isPlainRecord(skillRecord.moderation)
        ? skillRecord.moderation
        : undefined;
    if (moderation === undefined) return undefined;

    const isMalwareBlocked = moderation.isMalwareBlocked === true;
    const isSuspicious = moderation.isSuspicious === true;
    const parsedVerdict = parseRiskVerdict(moderation.verdict);
    const flagsSet = new Set<string>([
      ...(readStringArray(moderation.flags) ?? []),
      ...(readStringArray(moderation.reasons) ?? []),
    ]);
    if (isMalwareBlocked) flagsSet.add("malware-blocked");
    if (isSuspicious) flagsSet.add("suspicious");
    const flags = Array.from(flagsSet).slice(0, 32);
    const summary =
      readOptionalTrimmedString(moderation.summary) ?? readOptionalTrimmedString(moderation.reason);

    const verdict: MarketplaceSecurityEvaluation["verdict"] =
      isMalwareBlocked || parsedVerdict === "warning"
        ? "warning"
        : isSuspicious || parsedVerdict === "caution"
          ? "caution"
          : parsedVerdict !== undefined
            ? parsedVerdict
            : moderation.isMalwareBlocked === false && moderation.isSuspicious === false
              ? "safe"
              : "unknown";

    return {
      provider: "clawhub-moderation",
      verdict,
      ...(summary !== undefined ? { summary } : {}),
      ...(flags.length > 0 ? { flags } : {}),
    } satisfies MarketplaceSecurityEvaluation;
  },
);
