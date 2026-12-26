import {
  defaultMarketplacePropagationForKind,
  IsoDateTime,
  MarketplacePreviewId,
  skillFailureMessage,
  SkillManagerError,
  type MarketplaceCatalogResult,
  type MarketplaceInstallInput,
  type MarketplaceInstallResult,
  type MarketplacePreview,
  type MarketplacePreviewFile,
  type MarketplacePreviewInput,
  type MarketplaceSearchInput,
  type MarketplaceSearchResult,
  type MarketplaceSkillSummary,
  type MarketplaceSourceDescriptor,
  type MarketplaceSourceKind,
  type MarketplaceSourceWarning,
  type SkillDigest,
  type SkillSource,
  type SkillSourceRef,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SkillManager from "./SkillManager.ts";
import * as SkillMarketplaceAdapters from "./SkillMarketplaceAdapters.ts";
import * as SkillMarketplaceArchive from "./SkillMarketplaceArchive.ts";
import * as SkillPackages from "./SkillPackages.ts";
import * as SkillSyncStore from "./SkillSyncStore.ts";

const MAX_PREVIEWS = 8;
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const MAX_LOCATOR_LENGTH = 1024;
const MAX_REQUESTED_SKILL_LENGTH = 256;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const SAFE_VERSION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/;
const SCRIPT_EXTENSION_PATTERN = /\.(sh|bash|zsh|py|js|mjs|cjs|ts|rb|ps1|bat|cmd)$/i;
const SKILLS_REPO_SHORTHAND_PATTERN = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+(?:@[a-zA-Z0-9._/-]+)?$/;

const isSkillManagerError = Schema.is(SkillManagerError);

function normalizeRegistry(raw: string | undefined): string {
  return (raw ?? "").trim().replace(/\/+$/, "");
}

function isSafeSkillsRepoShorthand(locator: string): boolean {
  if (!SKILLS_REPO_SHORTHAND_PATTERN.test(locator) || locator.includes("..")) {
    return false;
  }
  const atIndex = locator.indexOf("@");
  const repoPart = atIndex === -1 ? locator : locator.slice(0, atIndex);
  const refPart = atIndex === -1 ? undefined : locator.slice(atIndex + 1);
  const [owner, repo] = repoPart.split("/");
  if (
    owner === undefined ||
    repo === undefined ||
    owner === "." ||
    repo === "." ||
    owner.startsWith(".") ||
    owner.startsWith("-") ||
    repo.startsWith("-")
  ) {
    return false;
  }
  if (refPart !== undefined) {
    if (
      refPart.length === 0 ||
      refPart.startsWith("-") ||
      refPart.startsWith("/") ||
      refPart.endsWith("/") ||
      refPart.includes("//") ||
      !SkillMarketplaceArchive.isSafeGitRef(refPart)
    ) {
      return false;
    }
  }
  return true;
}

function assertRegistryMatches(
  explicitRegistry: string,
  expectedRegistry: string,
): Effect.Effect<void, SkillManagerError> {
  if (explicitRegistry.length > 0 && explicitRegistry !== normalizeRegistry(expectedRegistry)) {
    return Effect.fail(
      new SkillManagerError({
        operation: "preview",
        reason: "invalid-package",
        diagnostics: "Requested skill registry does not match the configured marketplace source.",
      }),
    );
  }
  return Effect.void;
}

interface CachedPreview {
  readonly previewId: MarketplacePreviewId;
  readonly stagingDir: string;
  readonly packageDir: string;
  readonly digest: SkillDigest;
  readonly sourceKind: MarketplaceSourceKind;
  readonly sourceRef: SkillSourceRef;
  readonly versionLabel?: string;
  readonly expiresAtMs: number;
  readonly inUse: number;
}

interface ResolvedPreviewTarget {
  readonly source: SkillSource;
  readonly sourceId: string;
  readonly sourceKind: MarketplaceSourceKind;
  readonly sourceLabel: string;
  readonly normalizedRef: SkillSourceRef;
  readonly fetchLocator: string;
  readonly evaluationSlug?: string;
  readonly evaluationBaseUrl?: string;
}

function popularityTotal(item: MarketplaceSkillSummary): number {
  return (item.popularity?.downloads ?? 0) + (item.popularity?.installs ?? 0);
}

function updatedAtMs(item: MarketplaceSkillSummary): number {
  if (item.updatedAt === undefined) return -1;
  const parsed = Date.parse(item.updatedAt);
  return Number.isFinite(parsed) ? parsed : -1;
}

function sortMergedItems(
  items: ReadonlyArray<MarketplaceSkillSummary>,
  sort: "popular" | "recent",
): ReadonlyArray<MarketplaceSkillSummary> {
  return items.toSorted((left, right) => {
    if (sort === "recent") {
      const timeDiff = updatedAtMs(right) - updatedAtMs(left);
      if (timeDiff !== 0) return timeDiff;
    }
    const popDiff = popularityTotal(right) - popularityTotal(left);
    if (popDiff !== 0) return popDiff;
    const starDiff = (right.popularity?.stars ?? 0) - (left.popularity?.stars ?? 0);
    if (starDiff !== 0) return starDiff;
    const scoreDiff = (right.popularity?.score ?? 0) - (left.popularity?.score ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    return left.name.localeCompare(right.name);
  });
}

function stripVersionSuffix(locator: string): string {
  const atIndex = locator.lastIndexOf("@");
  return atIndex === -1 ? locator : locator.slice(0, atIndex);
}

function extractClawHubSlug(locator: string): string {
  const withoutVersion = stripVersionSuffix(locator);
  const segments = withoutVersion.split("/").filter((segment) => segment.length > 0);
  return segments.at(-1) ?? withoutVersion;
}

export class SkillMarketplaceService extends Context.Service<
  SkillMarketplaceService,
  {
    readonly catalog: Effect.Effect<MarketplaceCatalogResult, SkillManagerError>;
    readonly search: (
      input: MarketplaceSearchInput,
    ) => Effect.Effect<MarketplaceSearchResult, SkillManagerError>;
    readonly preview: (
      input: MarketplacePreviewInput,
    ) => Effect.Effect<MarketplacePreview, SkillManagerError>;
    readonly install: (
      input: MarketplaceInstallInput,
    ) => Effect.Effect<MarketplaceInstallResult, SkillManagerError>;
  }
>()("t3/skills/SkillMarketplaceService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* HostProcess.Environment;
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const skillManager = yield* SkillManager.SkillManager;
  const packages = yield* SkillPackages.SkillPackages;
  const layerHttpClient = yield* Effect.serviceOption(
    SkillMarketplaceArchive.MarketplaceHttpClient,
  );
  const customCatalogCache = yield* SkillMarketplaceAdapters.makeCustomCatalogCache;
  const previewCacheRef = yield* Ref.make<Map<MarketplacePreviewId, CachedPreview>>(new Map());
  const previewCacheLock = yield* Semaphore.make(1);

  const previewsRoot = path.join(config.stateDir, "skills", "staging", "previews");

  const removeDirQuietly = (directory: string) =>
    fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore);

  yield* Effect.addFinalizer(() =>
    Ref.modify(
      previewCacheRef,
      (current) => [Array.from(current.values()), new Map()] as const,
    ).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(entries, (entry) => removeDirQuietly(entry.stagingDir), { discard: true }),
      ),
      Effect.ignore,
    ),
  );

  // Shared helpers run inside the enclosing catalog/search/preview/install spans.
  const resolveHttpFetch = Effect.fnUntraced(function* () {
    const callClient = yield* Effect.serviceOption(SkillMarketplaceArchive.MarketplaceHttpClient);
    const active = Option.isSome(callClient) ? callClient : layerHttpClient;
    return Option.isSome(active) ? active.value.fetch : undefined;
  });

  const loadCatalogState = Effect.fnUntraced(function* () {
    const [settings, snapshot] = yield* Effect.all([
      serverSettings.getSettings,
      skillManager.snapshot,
    ]);
    const descriptors = SkillMarketplaceAdapters.buildMarketplaceCatalog({
      sources: snapshot.sources,
      meituanIntegrationEnabled: settings.meituanIntegrationEnabled,
    });
    return {
      settings,
      snapshot,
      descriptors,
    };
  });

  const resolvePreviewTarget = Effect.fnUntraced(function* (
    input: MarketplacePreviewInput,
    sources: ReadonlyArray<SkillSource>,
    meituanIntegrationEnabled: boolean,
  ): Effect.fn.Return<ResolvedPreviewTarget, SkillManagerError> {
    const { ref } = input;
    if (ref.kind === "local") {
      return yield* new SkillManagerError({
        operation: "preview",
        reason: "invalid-package",
        diagnostics: "Local filesystem sources cannot be previewed through the marketplace.",
      });
    }

    const locator = ref.locator.trim();
    if (
      locator.length === 0 ||
      locator.length > MAX_LOCATOR_LENGTH ||
      locator.startsWith("-") ||
      CONTROL_CHAR_PATTERN.test(locator)
    ) {
      return yield* new SkillManagerError({
        operation: "preview",
        reason: "invalid-package",
        diagnostics: "Skill locator is missing, too long, or contains disallowed characters.",
      });
    }

    const requestedSkill = ref.requestedSkill.trim();
    if (
      requestedSkill.length > MAX_REQUESTED_SKILL_LENGTH ||
      requestedSkill.startsWith("-") ||
      CONTROL_CHAR_PATTERN.test(requestedSkill)
    ) {
      return yield* new SkillManagerError({
        operation: "preview",
        reason: "invalid-package",
        diagnostics: "Requested skill identifier is too long or contains disallowed characters.",
      });
    }

    const version = input.version?.trim();
    if (version !== undefined && version.length > 0 && !SAFE_VERSION_PATTERN.test(version)) {
      return yield* new SkillManagerError({
        operation: "preview",
        reason: "invalid-package",
        diagnostics: "Requested skill version contains disallowed characters.",
      });
    }

    if (ref.registry !== undefined && CONTROL_CHAR_PATTERN.test(ref.registry)) {
      return yield* new SkillManagerError({
        operation: "preview",
        reason: "invalid-package",
        diagnostics: "Requested skill registry contains disallowed characters.",
      });
    }
    const explicitRegistry = normalizeRegistry(ref.registry);

    if (ref.kind === "mtskills") {
      if (meituanIntegrationEnabled !== true) {
        return yield* new SkillManagerError({
          operation: "preview",
          reason: "source-disabled",
          diagnostics: "Meituan skills integration is disabled.",
        });
      }
      const matched = sources.find(
        (entry) => entry.id === ref.sourceId && entry.kind === "mtskills",
      );
      if (matched === undefined) {
        return yield* new SkillManagerError({
          operation: "preview",
          reason: "not-found",
          diagnostics: `Marketplace source "${ref.sourceId}" is not configured.`,
        });
      }
      if (!matched.enabled) {
        return yield* new SkillManagerError({
          operation: "preview",
          reason: "source-disabled",
          diagnostics: "Meituan skills source is disabled or not configured.",
        });
      }
      const registry = normalizeRegistry(matched.registry);
      yield* assertRegistryMatches(explicitRegistry, registry);
      return {
        source: matched,
        sourceId: matched.id,
        sourceKind: "mtskills",
        sourceLabel: matched.label,
        normalizedRef: {
          kind: "mtskills",
          sourceId: matched.id,
          locator,
          requestedSkill,
          ...(registry.length > 0 ? { registry } : {}),
        },
        fetchLocator: locator,
      };
    }

    if (ref.kind === "skillhub" || ref.kind === "clawhub") {
      const defaultId = ref.kind;
      const defaultLabel = ref.kind === "skillhub" ? "Tencent SkillHub" : "ClawHub";
      const defaultUrl =
        ref.kind === "skillhub"
          ? SkillMarketplaceAdapters.DEFAULT_SKILLHUB_BASE_URL
          : SkillMarketplaceAdapters.DEFAULT_CLAWHUB_BASE_URL;
      const matched = sources.find((entry) => entry.id === ref.sourceId && entry.kind === ref.kind);
      if (matched === undefined && ref.sourceId !== defaultId) {
        return yield* new SkillManagerError({
          operation: "preview",
          reason: "not-found",
          diagnostics: `Marketplace source "${ref.sourceId}" is not configured.`,
        });
      }
      if (matched !== undefined && !matched.enabled) {
        return yield* new SkillManagerError({
          operation: "preview",
          reason: "source-disabled",
        });
      }
      const candidateRegistry = matched?.registry.trim() || defaultUrl;
      const validatedUrl = yield* SkillMarketplaceArchive.validateMarketplaceHttpUrl(
        candidateRegistry,
        {
          allowHttp: SkillMarketplaceArchive.isLocalLoopbackHttpUrl(candidateRegistry),
          operation: "preview",
        },
      );
      const baseUrl = `${validatedUrl.origin}${validatedUrl.pathname.replace(/\/+$/, "")}`;
      yield* assertRegistryMatches(explicitRegistry, baseUrl);
      const effectiveSource: SkillSource = matched
        ? { ...matched, registry: baseUrl }
        : {
            id: defaultId,
            label: defaultLabel,
            kind: ref.kind,
            enabled: true,
            executable: "",
            registry: baseUrl,
          };
      const evalSlug =
        ref.kind === "clawhub" ? extractClawHubSlug(locator) : stripVersionSuffix(locator);
      const fetchLocator =
        version !== undefined && version.length > 0 && !locator.includes("@")
          ? `${locator}@${version}`
          : locator;
      return {
        source: effectiveSource,
        sourceId: effectiveSource.id,
        sourceKind: ref.kind,
        sourceLabel: effectiveSource.label,
        normalizedRef: {
          kind: ref.kind,
          sourceId: effectiveSource.id,
          locator,
          requestedSkill: requestedSkill || evalSlug,
          registry: baseUrl,
        },
        fetchLocator,
        evaluationSlug: evalSlug,
        evaluationBaseUrl: baseUrl,
      };
    }

    if (ref.kind === "skills") {
      const matched =
        sources.find((entry) => entry.id === ref.sourceId && entry.kind === "skills") ??
        (ref.sourceId === "skills-sh"
          ? sources.find((entry) => entry.id === "community" && entry.kind === "skills")
          : undefined);
      if (matched === undefined && ref.sourceId !== "community" && ref.sourceId !== "skills-sh") {
        return yield* new SkillManagerError({
          operation: "preview",
          reason: "not-found",
          diagnostics: `Marketplace source "${ref.sourceId}" is not configured.`,
        });
      }
      if (matched !== undefined && !matched.enabled) {
        return yield* new SkillManagerError({
          operation: "preview",
          reason: "source-disabled",
        });
      }
      const effectiveSource: SkillSource = matched ?? {
        id: "community",
        label: "skills.sh",
        kind: "skills",
        enabled: true,
        executable: "",
        registry: "https://registry.npmjs.org",
      };
      yield* assertRegistryMatches(explicitRegistry, effectiveSource.registry);
      if (!isSafeSkillsRepoShorthand(locator)) {
        yield* SkillMarketplaceArchive.validateMarketplaceHttpUrl(locator, {
          allowHttp: false,
          operation: "preview",
        });
      }
      return {
        source: effectiveSource,
        sourceId: "skills-sh",
        sourceKind: "skills",
        sourceLabel: "skills.sh",
        normalizedRef: {
          kind: "skills",
          sourceId: effectiveSource.id,
          locator,
          requestedSkill,
        },
        fetchLocator: locator,
      };
    }

    // Custom git or marketplace source.
    const matched = sources.find(
      (entry) =>
        entry.id === ref.sourceId &&
        (entry.kind === ref.kind || (ref.kind === "marketplace" && entry.kind === "git")),
    );
    if (matched === undefined) {
      return yield* new SkillManagerError({
        operation: "preview",
        reason: "not-found",
        diagnostics: `Marketplace source "${ref.sourceId}" is not configured.`,
      });
    }
    if (!matched.enabled) {
      return yield* new SkillManagerError({
        operation: "preview",
        reason: "source-disabled",
      });
    }
    const effectiveSource: SkillSource =
      matched.kind === ref.kind ? matched : { ...matched, kind: ref.kind };
    const registry = matched.registry.trim();
    if (registry.length === 0) {
      return yield* new SkillManagerError({
        operation: "preview",
        reason: "invalid-package",
        diagnostics: `Custom ${matched.kind} source "${matched.label}" has no registry URL configured.`,
      });
    }
    yield* assertRegistryMatches(explicitRegistry, registry);
    if (locator !== registry) {
      return yield* new SkillManagerError({
        operation: "preview",
        reason: "invalid-package",
        diagnostics: "Skill locator must match the configured custom source registry.",
      });
    }
    return {
      source: effectiveSource,
      sourceId: matched.id,
      sourceKind: ref.kind,
      sourceLabel: matched.label,
      normalizedRef: {
        kind: ref.kind,
        sourceId: matched.id,
        locator: registry,
        requestedSkill,
        registry,
      },
      fetchLocator: registry,
    };
  });

  const catalog: Effect.Effect<MarketplaceCatalogResult, SkillManagerError> = Effect.gen(
    function* () {
      const { descriptors } = yield* loadCatalogState();
      return { sources: descriptors } satisfies MarketplaceCatalogResult;
    },
  ).pipe(
    Effect.withSpan("SkillMarketplaceService.catalog"),
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "catalog", reason: "io", cause }),
    ),
  );

  const search = Effect.fn("SkillMarketplaceService.search")(
    function* (input: MarketplaceSearchInput) {
      const { settings, snapshot, descriptors } = yield* loadCatalogState();
      const query = (input.query ?? "").trim();
      const sort = input.sort ?? "popular";
      const verifiedOnly = input.verifiedOnly === true;
      const page = input.page ?? 1;
      const pageSize = input.pageSize ?? 20;
      const fetchFn = yield* resolveHttpFetch();

      let targetDescriptors: ReadonlyArray<MarketplaceSourceDescriptor>;
      if (input.sourceId !== undefined) {
        const matched = descriptors.find((entry) => entry.id === input.sourceId);
        if (matched === undefined) {
          const hiddenMeituan = snapshot.sources.find(
            (entry) => entry.id === input.sourceId && entry.kind === "mtskills",
          );
          if (hiddenMeituan !== undefined && !settings.meituanIntegrationEnabled) {
            return yield* new SkillManagerError({
              operation: "search",
              reason: "source-disabled",
              diagnostics: "Meituan skills integration is disabled.",
            });
          }
          return yield* new SkillManagerError({
            operation: "search",
            reason: "not-found",
            diagnostics: `Marketplace source "${input.sourceId}" was not found.`,
          });
        }
        if (!matched.enabled) {
          return {
            items: [],
            hasMore: false,
            warnings: [
              {
                sourceId: matched.id,
                sourceLabel: matched.label,
                reason: "source-disabled",
                message: skillFailureMessage("source-disabled"),
              },
            ],
          } satisfies MarketplaceSearchResult;
        }
        targetDescriptors = [matched];
      } else {
        targetDescriptors = descriptors.filter(
          (entry) => entry.enabled && (query.length > 0 || entry.capabilities.browse),
        );
      }

      const outcomes = yield* Effect.forEach(
        targetDescriptors,
        (descriptor) => {
          const configuredSource = snapshot.sources.find((entry) => entry.id === descriptor.id);
          return SkillMarketplaceAdapters.searchMarketplaceSource({
            descriptor,
            configuredSource,
            query,
            sort,
            verifiedOnly,
            page,
            pageSize,
            meituanIntegrationEnabled: settings.meituanIntegrationEnabled,
            stateDir: config.stateDir,
            environment,
            spawner,
            packages,
            customCatalogCache,
            fetch: fetchFn,
          });
        },
        { concurrency: 4 },
      );

      const mergedItems: Array<MarketplaceSkillSummary> = [];
      const warnings: Array<MarketplaceSourceWarning> = [];
      let hasMore = false;
      for (const outcome of outcomes) {
        mergedItems.push(...outcome.items);
        if (outcome.hasMore) hasMore = true;
        if (outcome.warning !== undefined) warnings.push(outcome.warning);
      }

      const dedupedItems = SkillMarketplaceAdapters.dedupeMarketplaceItems(mergedItems);
      const items =
        targetDescriptors.length > 1 ? sortMergedItems(dedupedItems, sort) : dedupedItems;

      return {
        items,
        hasMore,
        warnings,
      } satisfies MarketplaceSearchResult;
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(SecureRandom.SecureRandom, random),
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "search", reason: "io", cause }),
    ),
  );

  const preview = Effect.fn("SkillMarketplaceService.preview")(
    function* (input: MarketplacePreviewInput) {
      const { settings, snapshot } = yield* loadCatalogState();
      const target = yield* resolvePreviewTarget(
        input,
        snapshot.sources,
        settings.meituanIntegrationEnabled,
      );
      const fetchFn = yield* resolveHttpFetch();

      const previewId = MarketplacePreviewId.make(
        `prev-${yield* random.uuidV4().pipe(Effect.orDie)}`,
      );
      const stagingDir = path.join(previewsRoot, previewId);
      let cached = false;

      return yield* Effect.gen(function* () {
        yield* fs.makeDirectory(stagingDir, { recursive: true });

        const evaluationEffect =
          target.sourceKind === "skillhub" &&
          target.evaluationSlug !== undefined &&
          target.evaluationBaseUrl !== undefined
            ? SkillMarketplaceAdapters.fetchSkillHubEvaluation({
                slug: target.evaluationSlug,
                baseUrl: target.evaluationBaseUrl,
                environment,
                fetch: fetchFn,
              })
            : target.sourceKind === "clawhub" &&
                target.evaluationSlug !== undefined &&
                target.evaluationBaseUrl !== undefined
              ? SkillMarketplaceAdapters.fetchClawHubEvaluation({
                  slug: target.evaluationSlug,
                  baseUrl: target.evaluationBaseUrl,
                  environment,
                  fetch: fetchFn,
                })
              : Effect.undefined;

        const fetchEffect = packages.fetch({
          source: target.source,
          locator: target.fetchLocator,
          skill: target.normalizedRef.requestedSkill,
          staging: stagingDir,
        });

        const [pkg, evaluation] = yield* Effect.all([fetchEffect, evaluationEffect], {
          concurrency: 2,
        });

        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(nowMs)));
        const requestedVersion = input.version?.trim();
        const versionLabel =
          requestedVersion && requestedVersion.length > 0 ? requestedVersion : pkg.version;
        const skillId = SkillSyncStore.legacySkillIdToSkillId(pkg.name);

        const [release, skillMd] = yield* Effect.all([
          packages.extractRelease({
            directory: pkg.directory,
            skillId,
            createdAt: nowIso,
            ...(versionLabel !== undefined ? { label: versionLabel } : {}),
            inspected: pkg,
          }),
          packages.readFileText(pkg.directory, "SKILL.md"),
        ]);

        const previewFiles: Array<MarketplacePreviewFile> = yield* Effect.forEach(
          pkg.files,
          (file) =>
            fs.stat(path.join(pkg.directory, ...file.path.split("/"))).pipe(
              Effect.map((info): MarketplacePreviewFile => {
                const isSkillMd = file.path.toLowerCase() === "skill.md";
                const isReference = file.path.startsWith("references/");
                const isScript =
                  !isSkillMd &&
                  (file.path.startsWith("scripts/") ||
                    !file.hash.startsWith("0:") ||
                    SCRIPT_EXTENSION_PATTERN.test(file.path));
                return {
                  path: file.path,
                  sizeBytes: Math.max(0, Number(info.size)),
                  isScript,
                  isReference,
                  isSkillMd,
                };
              }),
            ),
        );

        const expiresAtMs = nowMs + PREVIEW_TTL_MS;
        const expiresAt = IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)));

        const evictedDirs = yield* Effect.uninterruptible(
          previewCacheLock.withPermits(1)(
            Ref.modify(previewCacheRef, (current) => {
              const next = new Map<MarketplacePreviewId, CachedPreview>();
              const toDelete: Array<string> = [];
              for (const [id, entry] of current) {
                if (nowMs >= entry.expiresAtMs && entry.inUse === 0) {
                  toDelete.push(entry.stagingDir);
                } else {
                  next.set(id, entry);
                }
              }
              while (next.size >= MAX_PREVIEWS) {
                let victimId: MarketplacePreviewId | undefined;
                for (const [id, entry] of next) {
                  if (entry.inUse === 0) {
                    victimId = id;
                    break;
                  }
                }
                if (victimId === undefined) break;
                const victim = next.get(victimId)!;
                next.delete(victimId);
                toDelete.push(victim.stagingDir);
              }
              next.set(previewId, {
                previewId,
                stagingDir,
                packageDir: pkg.directory,
                digest: pkg.digest,
                sourceKind: target.sourceKind,
                sourceRef: target.normalizedRef,
                ...(versionLabel !== undefined ? { versionLabel } : {}),
                expiresAtMs,
                inUse: 0,
              });
              cached = true;
              return [toDelete, next] as const;
            }),
          ),
        );

        yield* Effect.forEach(evictedDirs, removeDirQuietly, { discard: true });

        return {
          previewId,
          sourceId: target.sourceId,
          sourceKind: target.sourceKind,
          sourceLabel: target.sourceLabel,
          ref: target.normalizedRef,
          declaredName: release.declaredName,
          description: release.description,
          digest: pkg.digest,
          ...(versionLabel !== undefined ? { versionLabel } : {}),
          capabilities: release.capabilities,
          skillMdText: skillMd.text,
          skillMdTruncated: skillMd.truncated,
          files: previewFiles,
          totalBytes: pkg.totalBytes,
          ...(evaluation !== undefined ? { evaluation } : {}),
          defaultPropagation: defaultMarketplacePropagationForKind(target.sourceKind),
          expiresAt,
        } satisfies MarketplacePreview;
      }).pipe(
        Effect.onExit((exit) =>
          !cached
            ? removeDirQuietly(stagingDir)
            : Exit.isFailure(exit)
              ? previewCacheLock
                  .withPermits(1)(
                    Ref.update(previewCacheRef, (current) => {
                      const next = new Map(current);
                      next.delete(previewId);
                      return next;
                    }),
                  )
                  .pipe(Effect.andThen(removeDirQuietly(stagingDir)))
              : Effect.void,
        ),
      );
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "preview", reason: "io", cause }),
    ),
  );

  const install = Effect.fn("SkillMarketplaceService.install")(
    function* (input: MarketplaceInstallInput) {
      let installed = false;
      let tampered = false;

      return yield* Effect.acquireUseRelease(
        previewCacheLock.withPermits(1)(
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            const current = yield* Ref.get(previewCacheRef);
            const entry = current.get(input.previewId);
            if (entry === undefined) {
              return { _tag: "expired" as const, dirToDelete: undefined };
            }
            if (nowMs >= entry.expiresAtMs) {
              if (entry.inUse === 0) {
                const next = new Map(current);
                next.delete(input.previewId);
                yield* Ref.set(previewCacheRef, next);
                return { _tag: "expired" as const, dirToDelete: entry.stagingDir };
              }
              return { _tag: "expired" as const, dirToDelete: undefined };
            }
            if (entry.digest !== input.expectedDigest) {
              return { _tag: "mismatch" as const };
            }
            if (entry.inUse > 0) {
              return { _tag: "busy" as const };
            }
            const next = new Map(current);
            next.set(input.previewId, { ...entry, inUse: entry.inUse + 1 });
            yield* Ref.set(previewCacheRef, next);
            return { _tag: "claimed" as const, entry };
          }),
        ),
        (claim) =>
          Effect.gen(function* () {
            if (claim._tag === "expired") {
              if (claim.dirToDelete !== undefined) {
                yield* removeDirQuietly(claim.dirToDelete);
              }
              return yield* new SkillManagerError({
                operation: "install",
                reason: "candidate-changed",
                diagnostics: "Preview expired. Please preview the skill again before installing.",
              });
            }

            if (claim._tag === "mismatch") {
              return yield* new SkillManagerError({
                operation: "install",
                reason: "candidate-changed",
                diagnostics: "Expected skill digest does not match the previewed package.",
              });
            }

            if (claim._tag === "busy") {
              return yield* new SkillManagerError({
                operation: "install",
                reason: "busy",
                diagnostics: "This skill preview is already being installed.",
              });
            }

            const { entry } = claim;
            if (entry.sourceKind === "mtskills") {
              const settings = yield* serverSettings.getSettings;
              if (settings.meituanIntegrationEnabled !== true) {
                return yield* new SkillManagerError({
                  operation: "install",
                  reason: "source-disabled",
                  diagnostics: "Meituan skills integration is disabled.",
                });
              }
            }

            const currentSnapshot = yield* skillManager.snapshot;
            const { sourceKind, sourceRef } = entry;
            if (sourceKind === "git" || sourceKind === "marketplace") {
              const matchedSource = currentSnapshot.sources.find(
                (source) =>
                  source.id === sourceRef.sourceId &&
                  (source.kind === sourceKind ||
                    (sourceKind === "marketplace" && source.kind === "git")),
              );
              if (matchedSource === undefined) {
                return yield* new SkillManagerError({
                  operation: "install",
                  reason: "not-found",
                  diagnostics: `Marketplace source "${sourceRef.sourceId}" is no longer configured.`,
                });
              }
              if (!matchedSource.enabled) {
                return yield* new SkillManagerError({
                  operation: "install",
                  reason: "source-disabled",
                  diagnostics: `Marketplace source "${matchedSource.label}" is disabled.`,
                });
              }
            } else if (sourceKind === "mtskills") {
              const matchedSource = currentSnapshot.sources.find(
                (source) => source.id === sourceRef.sourceId && source.kind === "mtskills",
              );
              if (matchedSource === undefined) {
                return yield* new SkillManagerError({
                  operation: "install",
                  reason: "not-found",
                  diagnostics: `Marketplace source "${sourceRef.sourceId}" is no longer configured.`,
                });
              }
              if (!matchedSource.enabled) {
                return yield* new SkillManagerError({
                  operation: "install",
                  reason: "source-disabled",
                  diagnostics: "Meituan skills source is disabled or not configured.",
                });
              }
            } else if (sourceKind === "skillhub" || sourceKind === "clawhub") {
              const matchedSource = currentSnapshot.sources.find(
                (source) => source.id === sourceRef.sourceId && source.kind === sourceKind,
              );
              if (matchedSource === undefined && sourceRef.sourceId !== sourceKind) {
                return yield* new SkillManagerError({
                  operation: "install",
                  reason: "not-found",
                  diagnostics: `Marketplace source "${sourceRef.sourceId}" is no longer configured.`,
                });
              }
              if (matchedSource !== undefined && !matchedSource.enabled) {
                return yield* new SkillManagerError({
                  operation: "install",
                  reason: "source-disabled",
                  diagnostics: `Marketplace source "${matchedSource.label}" is disabled.`,
                });
              }
            } else if (sourceKind === "skills") {
              const matchedSource =
                currentSnapshot.sources.find(
                  (source) => source.id === sourceRef.sourceId && source.kind === "skills",
                ) ??
                (sourceRef.sourceId === "skills-sh"
                  ? currentSnapshot.sources.find(
                      (source) => source.id === "community" && source.kind === "skills",
                    )
                  : undefined);
              if (
                matchedSource === undefined &&
                sourceRef.sourceId !== "community" &&
                sourceRef.sourceId !== "skills-sh"
              ) {
                return yield* new SkillManagerError({
                  operation: "install",
                  reason: "not-found",
                  diagnostics: `Marketplace source "${sourceRef.sourceId}" is no longer configured.`,
                });
              }
              if (matchedSource !== undefined && !matchedSource.enabled) {
                return yield* new SkillManagerError({
                  operation: "install",
                  reason: "source-disabled",
                  diagnostics: `Marketplace source "${matchedSource.label}" is disabled.`,
                });
              }
            }

            const result = yield* skillManager
              .installFromVerifiedDirectory({
                directory: entry.packageDir,
                expectedDigest: input.expectedDigest,
                source: entry.sourceRef,
                ...(entry.versionLabel !== undefined ? { versionLabel: entry.versionLabel } : {}),
                propagation: input.propagation,
                scope: input.scope,
                ...(input.policy !== undefined ? { policy: input.policy } : {}),
              })
              .pipe(
                Effect.tapError((error) =>
                  Effect.sync(() => {
                    if (error.reason === "candidate-changed") {
                      tampered = true;
                    }
                  }),
                ),
              );
            installed = true;
            return result;
          }),
        (claim) =>
          claim._tag !== "claimed"
            ? claim._tag === "expired" && claim.dirToDelete !== undefined
              ? removeDirQuietly(claim.dirToDelete)
              : Effect.void
            : Effect.gen(function* () {
                const shouldDelete = yield* previewCacheLock.withPermits(1)(
                  Effect.gen(function* () {
                    const nowMs = yield* Clock.currentTimeMillis;
                    return yield* Ref.modify(previewCacheRef, (current) => {
                      const latest = current.get(input.previewId);
                      if (latest === undefined) {
                        return [installed || tampered, current] as const;
                      }
                      const next = new Map(current);
                      const remainingInUse = Math.max(0, latest.inUse - 1);
                      if (
                        (installed || tampered || nowMs >= latest.expiresAtMs) &&
                        remainingInUse === 0
                      ) {
                        next.delete(input.previewId);
                        return [true, next] as const;
                      }
                      next.set(input.previewId, {
                        ...latest,
                        inUse: remainingInUse,
                      });
                      return [false, next] as const;
                    });
                  }),
                );
                if (shouldDelete) {
                  yield* removeDirQuietly(claim.entry.stagingDir);
                }
              }),
      );
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "install", reason: "io", cause }),
    ),
  );

  return SkillMarketplaceService.of({
    catalog,
    search,
    preview,
    install,
  });
});

export const layer = Layer.effect(SkillMarketplaceService, make);
