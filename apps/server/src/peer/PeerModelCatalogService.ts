import {
  type Agent,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentHttpApi,
  type EnvironmentId,
  type IsoDateTime,
  OrchestratorMcpCapabilitiesResult,
  type PeerCatalogModel,
  type PeerCatalogProvider,
  type PeerCatalogQuotaStatus,
  type PeerCatalogUnavailableReason,
  type PeerLink,
  PeerLinkError,
  type PeerLinkStatus,
  type PeerModelCatalogEntry,
  type PeerModelCatalogListResult,
  type PeerModelCatalogSnapshot,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { resolveModelFavoriteSlug } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { collectLocalAgentCapabilities } from "../agent/resolveAgentExecution.ts";
import { resolveOptionalSelfInvocation } from "../meituan/meituanSsoMcpRegistration.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SkillManager from "../skills/SkillManager.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import {
  resolveProviderQuotaStatus,
  sanitizeProviderUnavailableReasons,
  serverProviderModelToCatalogModel,
} from "./CrossEnvironmentModelSelection.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

const PeerCatalogHttpApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);
const isPeerLinkError = Schema.is(PeerLinkError);

const PEER_CATALOG_TTL_MS = 30_000;
const PEER_CATALOG_FETCH_TIMEOUT = Duration.seconds(5);
const PEER_CATALOG_TOTAL_TIMEOUT = Duration.seconds(8);
const PEER_CATALOG_FETCH_CONCURRENCY = 4;

/** Narrowed read-only limits used only for legacy peers lacking `GET /peer/models/catalog`. */
const LEGACY_CATALOG_READ_LIMITS: PeerMcpClient.PeerCallLimits = {
  runtimeMode: "approval-required",
  interactionMode: "plan",
};

interface CachedPeerCatalog {
  readonly linkedAtIso: string;
  readonly access: PeerLink["access"];
  readonly label: string;
  readonly status: PeerLinkStatus;
  readonly partial: boolean;
  readonly providers: ReadonlyArray<PeerCatalogProvider>;
  readonly agents?: ReadonlyArray<Agent> | undefined;
  readonly virtualModels?: PeerModelCatalogSnapshot["virtualModels"];
  readonly availableMcpServers?: ReadonlyArray<string> | undefined;
  readonly availableSkills?: ReadonlyArray<string> | undefined;
  readonly fetchedAt: IsoDateTime | null;
  readonly cachedAtMs: number;
}

export interface PeerModelCatalogListOptions {
  readonly refresh?: boolean | undefined;
  readonly search?: string | undefined;
  readonly environmentIds?: ReadonlyArray<EnvironmentId> | undefined;
}

export class PeerModelCatalogService extends Context.Service<
  PeerModelCatalogService,
  {
    /** Sanitized local catalog served over `GET /peer/models/catalog` to linked peers. */
    readonly localCatalog: Effect.Effect<PeerModelCatalogSnapshot>;
    /** Cached/on-demand sanitized catalogs for all stored linked environments (respects link expiry/revocation). */
    readonly listPeerCatalogs: (
      options?: PeerModelCatalogListOptions,
    ) => Effect.Effect<PeerModelCatalogListResult, PeerLinkError>;
    /** Drops cached catalog data for one peer (e.g. after unlink or re-link). */
    readonly evict: (environmentId: EnvironmentId) => Effect.Effect<void>;
    /** Keeps the cache aligned with link invalidation/unlink events. */
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/PeerModelCatalogService") {}

function visibleModelsInOrder(
  provider: ServerProvider,
  preferences:
    | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
    | undefined,
): ReadonlyArray<ServerProviderModel> {
  const order = preferences?.modelOrder ?? [];
  const rank = new Map(order.map((slug, index) => [slug, index]));
  const rankOf = (model: ServerProviderModel) => rank.get(model.slug) ?? order.length;
  return provider.models
    .filter((model) => model.isCustom || !preferences?.hiddenModels?.includes(model.slug))
    .toSorted((left, right) => rankOf(left) - rankOf(right));
}

function legacyCapabilityToProviders(result: OrchestratorMcpCapabilitiesResult): {
  readonly providers: ReadonlyArray<PeerCatalogProvider>;
  readonly partial: boolean;
} {
  let partial = false;
  const providers: Array<PeerCatalogProvider> = result.providers.map((provider) => {
    if ((provider.omittedModels ?? 0) > 0) partial = true;
    const quotaExhausted = provider.constraints.some((entry) => /quota|0%/iu.test(entry));
    const reasons: Array<PeerCatalogUnavailableReason> = [];
    if (!provider.canRunChildTask) {
      if (quotaExhausted) reasons.push("quota_exhausted");
      else if (provider.constraints.some((entry) => /disabled/iu.test(entry))) {
        reasons.push("disabled");
      } else if (provider.constraints.some((entry) => /install/iu.test(entry))) {
        reasons.push("not_installed");
      } else if (provider.constraints.some((entry) => /auth|sign/iu.test(entry))) {
        reasons.push("unauthenticated");
      } else {
        reasons.push("unavailable");
      }
    }
    const quotaStatus: PeerCatalogQuotaStatus = quotaExhausted ? "exhausted" : "unknown";
    const models: Array<PeerCatalogModel> = provider.models.map((model) => ({
      slug: model.id,
      name: model.label ?? model.id,
      ...(model.options === undefined || model.options.length === 0
        ? {}
        : { options: model.options }),
      ...(model.favorite ? { favorite: true as const } : {}),
      quotaStatus,
    }));
    return {
      providerInstanceId: provider.providerInstanceId,
      driverKind: provider.driverKind,
      displayName: provider.displayName,
      models,
      ...(provider.omittedModels === undefined ? {} : { omittedModels: provider.omittedModels }),
      ...(provider.runtimeModes === undefined ? {} : { runtimeModes: provider.runtimeModes }),
      canRunChildTask: provider.canRunChildTask,
      quotaStatus,
      unavailableReasons: reasons,
    };
  });
  return { providers, partial };
}

function isHttpStatus(cause: unknown, status: number): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const response = Reflect.get(cause, "response");
  if (
    typeof response === "object" &&
    response !== null &&
    Reflect.get(response, "status") === status
  ) {
    return true;
  }
  return Reflect.get(cause, "status") === status;
}

const make = Effect.gen(function* () {
  const peerLinks = yield* PeerLinks.PeerLinks;
  const peerMcpClientOption = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  const httpClient = yield* PeerLinks.peerHttpClient;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const adapterRegistryOption = yield* Effect.serviceOption(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
  );
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const skillManagerOption = yield* Effect.serviceOption(SkillManager.SkillManager);
  const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;

  const cache = new Map<EnvironmentId, CachedPeerCatalog>();
  const inFlight = new Map<string, Deferred.Deferred<CachedPeerCatalog | null>>();
  const generationByEnv = new Map<EnvironmentId, number>();
  const fetchSemaphore = yield* Semaphore.make(PEER_CATALOG_FETCH_CONCURRENCY);
  const currentGeneration = (environmentId: EnvironmentId) =>
    generationByEnv.get(environmentId) ?? 0;

  const buildLocalCatalog = Effect.fn("PeerModelCatalogService.localCatalog")(function* () {
    const [descriptor, providers, settings, quotaSources, nowDate, syncedState, selfInvocation] =
      yield* Effect.all([
        serverEnvironment.getDescriptor,
        providerRegistry.getProviders,
        serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined)),
        usageLimitSources.current.pipe(Effect.orElseSucceed(() => [])),
        DateTime.now,
        Option.isSome(skillManagerOption)
          ? skillManagerOption.value.listSyncedState.pipe(Effect.orElseSucceed(() => undefined))
          : Effect.undefined,
        resolveOptionalSelfInvocation,
      ]);
    const nowMs = DateTime.toEpochMillis(nowDate);
    const capableIds = Option.isSome(adapterRegistryOption)
      ? new Set(yield* adapterRegistryOption.value.list())
      : new Set(providers.map((provider) => provider.instanceId));

    const entries: Array<PeerCatalogProvider> = providers.map((provider) => {
      const preferences = settings?.providerModelPreferences?.[provider.instanceId];
      const visible = visibleModelsInOrder(provider, preferences);
      const isFavorite = (model: ServerProviderModel) =>
        (settings?.favorites ?? []).some(
          (favorite) =>
            favorite.provider === provider.instanceId &&
            resolveModelFavoriteSlug([provider], favorite) === model.slug,
        );
      const catalogModels = visible.map((model) =>
        serverProviderModelToCatalogModel({
          provider,
          model,
          isFavorite: isFavorite(model),
          usageLimitSources: quotaSources,
          now: nowMs,
        }),
      );
      const providerQuotaStatus: PeerCatalogQuotaStatus =
        catalogModels.length > 0 &&
        catalogModels.every((model) => model.quotaStatus === "exhausted")
          ? "exhausted"
          : resolveProviderQuotaStatus({
              provider,
              model: null,
              usageLimitSources: quotaSources,
              now: nowMs,
            });
      const unavailableReasons = sanitizeProviderUnavailableReasons({
        provider,
        orchestrationCapable: capableIds.has(provider.instanceId),
        quotaExhausted: providerQuotaStatus === "exhausted",
      });
      return {
        providerInstanceId: provider.instanceId,
        driverKind: provider.driver,
        displayName: provider.displayName ?? null,
        ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
        models: catalogModels,
        ...(provider.supportedRuntimeModes === undefined ||
        provider.supportedRuntimeModes.length === 0
          ? {}
          : { runtimeModes: [...provider.supportedRuntimeModes] }),
        canRunChildTask: unavailableReasons.length === 0,
        quotaStatus: providerQuotaStatus,
        unavailableReasons,
      };
    });

    const localCapabilities = collectLocalAgentCapabilities({
      localEnvironmentId: descriptor.environmentId,
      settings: settings ?? DEFAULT_SERVER_SETTINGS,
      projectId: null,
      providers,
      ...(syncedState === undefined ? {} : { syncedState }),
      ...(selfInvocation === undefined ? {} : { selfInvocation }),
    });
    const { availableMcpServers, availableSkills } = localCapabilities;
    const agents = settings?.agents ? Object.values(settings.agents) : undefined;
    const virtualModels = settings?.virtualModels ?? undefined;

    return {
      environmentId: descriptor.environmentId,
      environmentLabel: descriptor.label,
      fetchedAt: DateTime.formatIso(nowDate),
      providers: entries,
      ...(agents === undefined ? {} : { agents }),
      ...(virtualModels === undefined ? {} : { virtualModels }),
      availableMcpServers,
      availableSkills,
    };
  });
  const localCatalog: PeerModelCatalogService["Service"]["localCatalog"] = Effect.suspend(() =>
    buildLocalCatalog(),
  );

  const fetchLegacyCatalog = Effect.fn("PeerModelCatalogService.fetchLegacyCatalog")(function* (
    environmentId: EnvironmentId,
    search: string | undefined,
  ): Effect.fn.Return<
    | { readonly kind: "ok"; readonly providers: ReadonlyArray<PeerCatalogProvider> }
    | { readonly kind: "expired" }
    | { readonly kind: "failed" }
  > {
    if (Option.isNone(peerMcpClientOption)) {
      return { kind: "failed" };
    }
    const trimmed = search?.trim();
    // Legacy peers reject undeclared top-level keys, so send only original `orchestrator_capabilities` fields.
    return yield* peerMcpClientOption.value
      .call({
        environmentId,
        tool: "orchestrator_capabilities",
        arguments: trimmed && trimmed.length > 0 ? { search: trimmed } : {},
        limits: LEGACY_CATALOG_READ_LIMITS,
        success: OrchestratorMcpCapabilitiesResult,
      })
      .pipe(
        Effect.timeout(PEER_CATALOG_FETCH_TIMEOUT),
        Effect.map((result) => ({
          kind: "ok" as const,
          providers: legacyCapabilityToProviders(result).providers,
        })),
        Effect.catch((error) =>
          Effect.succeed(
            PeerMcpClient.isPeerLinkExpiredFailure(error)
              ? ({ kind: "expired" } as const)
              : ({ kind: "failed" } as const),
          ),
        ),
      );
  });

  const fetchPeerCatalogUncached = Effect.fn("PeerModelCatalogService.fetchPeerCatalog")(function* (
    link: PeerLink,
    previous: CachedPeerCatalog | undefined,
    search: string | undefined,
  ): Effect.fn.Return<CachedPeerCatalog> {
    const nowDate = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(nowDate);
    const linkedAtIso = DateTime.formatIso(link.linkedAt);

    if (DateTime.isLessThanOrEqualTo(link.expiresAt, nowDate)) {
      return {
        linkedAtIso,
        access: link.access,
        label: link.label,
        status: "expired",
        partial: false,
        providers: [],
        fetchedAt: previous?.fetchedAt ?? null,
        cachedAtMs: nowMs,
      };
    }

    const fetchInner = Effect.gen(function* () {
      const resolvedOption = yield* peerLinks.resolve(link.environmentId).pipe(
        Effect.timeout(PEER_CATALOG_FETCH_TIMEOUT),
        Effect.asSome,
        Effect.catch((error) =>
          Effect.succeed(
            isPeerLinkError(error) && error.reason === "expired"
              ? ("expired" as const)
              : Option.none<PeerLinks.ResolvedPeerLink>(),
          ),
        ),
      );

      if (resolvedOption === "expired") {
        return {
          linkedAtIso,
          access: link.access,
          label: link.label,
          status: "expired" as const,
          partial: false,
          providers: [] as ReadonlyArray<PeerCatalogProvider>,
          fetchedAt: previous?.fetchedAt ?? null,
          cachedAtMs: nowMs,
        };
      }
      if (Option.isNone(resolvedOption)) {
        return {
          linkedAtIso,
          access: link.access,
          label: link.label,
          status: "unreachable" as const,
          partial: false,
          providers: [] as ReadonlyArray<PeerCatalogProvider>,
          fetchedAt: previous?.fetchedAt ?? null,
          cachedAtMs: nowMs,
        };
      }

      const resolved = resolvedOption.value;
      const peerLabel = resolved.link?.label ?? link.label;

      if (resolved.capabilities?.peerModelCatalog === true) {
        const fetched = yield* HttpApiClient.make(PeerCatalogHttpApi, {
          baseUrl: resolved.url,
          transformClient: HttpClient.mapRequest((request) =>
            HttpClientRequest.setHeaders(request, PeerLinks.peerAuthHeaders(resolved)),
          ),
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.flatMap((client) => client.peerLink.peerModelsCatalog({ headers: {} })),
          Effect.timeout(PEER_CATALOG_FETCH_TIMEOUT),
          Effect.map((snapshot) => ({ kind: "ok" as const, snapshot })),
          Effect.catch((cause) =>
            Effect.succeed(
              isHttpStatus(cause, 404)
                ? { kind: "unsupported" as const }
                : isHttpStatus(cause, 401)
                  ? { kind: "expired" as const }
                  : { kind: "failed" as const },
            ),
          ),
        );

        if (fetched.kind === "ok") {
          return {
            linkedAtIso,
            access: link.access,
            label: fetched.snapshot.environmentLabel || peerLabel,
            status: "reachable" as const,
            partial: fetched.snapshot.partial === true,
            providers: fetched.snapshot.providers,
            ...(fetched.snapshot.agents === undefined ? {} : { agents: fetched.snapshot.agents }),
            ...(fetched.snapshot.virtualModels === undefined
              ? {}
              : { virtualModels: fetched.snapshot.virtualModels }),
            ...(fetched.snapshot.availableMcpServers === undefined
              ? {}
              : { availableMcpServers: fetched.snapshot.availableMcpServers }),
            ...(fetched.snapshot.availableSkills === undefined
              ? {}
              : { availableSkills: fetched.snapshot.availableSkills }),
            fetchedAt: fetched.snapshot.fetchedAt,
            cachedAtMs: nowMs,
          };
        }
        if (fetched.kind === "expired") {
          return {
            linkedAtIso,
            access: link.access,
            label: peerLabel,
            status: "expired" as const,
            partial: false,
            providers: [] as ReadonlyArray<PeerCatalogProvider>,
            fetchedAt: previous?.fetchedAt ?? null,
            cachedAtMs: nowMs,
          };
        }
        if (fetched.kind === "failed") {
          return {
            linkedAtIso,
            access: link.access,
            label: peerLabel,
            status: "unreachable" as const,
            partial: false,
            providers: [] as ReadonlyArray<PeerCatalogProvider>,
            fetchedAt: previous?.fetchedAt ?? null,
            cachedAtMs: nowMs,
          };
        }
      }

      const legacy = yield* fetchLegacyCatalog(link.environmentId, search);
      if (legacy.kind === "ok") {
        return {
          linkedAtIso,
          access: link.access,
          label: peerLabel,
          status: "reachable" as const,
          // Legacy capability reads omit unavailable providers and quota telemetry, so always flag partial.
          partial: true,
          providers: legacy.providers,
          fetchedAt: DateTime.formatIso(nowDate),
          cachedAtMs: nowMs,
        };
      }
      if (legacy.kind === "expired") {
        return {
          linkedAtIso,
          access: link.access,
          label: peerLabel,
          status: "expired" as const,
          partial: false,
          providers: [] as ReadonlyArray<PeerCatalogProvider>,
          fetchedAt: previous?.fetchedAt ?? null,
          cachedAtMs: nowMs,
        };
      }
      return {
        linkedAtIso,
        access: link.access,
        label: peerLabel,
        status: "unreachable" as const,
        partial: false,
        providers: [] as ReadonlyArray<PeerCatalogProvider>,
        fetchedAt: previous?.fetchedAt ?? null,
        cachedAtMs: nowMs,
      };
    });

    return yield* fetchSemaphore
      .withPermits(1)(fetchInner)
      .pipe(
        Effect.timeout(PEER_CATALOG_TOTAL_TIMEOUT),
        Effect.orElseSucceed((): CachedPeerCatalog => ({
          linkedAtIso,
          access: link.access,
          label: link.label,
          status: "unreachable",
          partial: false,
          providers: [],
          fetchedAt: previous?.fetchedAt ?? null,
          cachedAtMs: nowMs,
        })),
      );
  });

  const getOrFetchForLink = (
    link: PeerLink,
    nowMs: number,
    options: PeerModelCatalogListOptions | undefined,
  ): Effect.Effect<CachedPeerCatalog> => {
    const linkedAtIso = DateTime.formatIso(link.linkedAt);
    const expiredNow = DateTime.toEpochMillis(link.expiresAt) <= nowMs;
    const existing = cache.get(link.environmentId);
    // Re-paired or modified links drop previous session cache immediately.
    const validPrevious =
      existing !== undefined &&
      existing.linkedAtIso === linkedAtIso &&
      existing.access === link.access
        ? existing
        : undefined;
    if (existing !== undefined && validPrevious === undefined) {
      cache.delete(link.environmentId);
    }
    if (expiredNow) {
      const expiredEntry: CachedPeerCatalog = {
        linkedAtIso,
        access: link.access,
        label: validPrevious?.label ?? link.label,
        status: "expired",
        partial: false,
        providers: [],
        fetchedAt: validPrevious?.fetchedAt ?? null,
        cachedAtMs: nowMs,
      };
      cache.set(link.environmentId, expiredEntry);
      return Effect.succeed(expiredEntry);
    }
    const isFresh =
      options?.refresh !== true &&
      validPrevious !== undefined &&
      validPrevious.status !== "expired" &&
      nowMs - validPrevious.cachedAtMs < PEER_CATALOG_TTL_MS &&
      // A truncated legacy snapshot cannot answer an uncached search query authoritatively.
      !(validPrevious.partial && options?.search !== undefined && options.search.trim().length > 0);
    if (isFresh) {
      return Effect.succeed(validPrevious);
    }

    const searchKey = options?.search?.trim() ?? "";
    const initialGeneration = currentGeneration(link.environmentId);
    const runAttempt = (): Effect.Effect<CachedPeerCatalog> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const capturedGeneration = currentGeneration(link.environmentId);
          // Include generation, session identity, and search scope (when full catalog is not yet known).
          const scopedSearch =
            validPrevious === undefined || validPrevious.partial ? searchKey : "";
          const flightKey = [
            encodeURIComponent(link.environmentId),
            String(capturedGeneration),
            encodeURIComponent(linkedAtIso),
            encodeURIComponent(link.access),
            encodeURIComponent(scopedSearch),
          ].join(":");
          const active = inFlight.get(flightKey);
          if (active !== undefined) {
            const awaited = yield* restore(Deferred.await(active));
            if (awaited !== null) return awaited;
            return yield* restore(runAttempt());
          }
          const deferred = Deferred.makeUnsafe<CachedPeerCatalog | null>();
          inFlight.set(flightKey, deferred);
          return yield* restore(
            fetchPeerCatalogUncached(link, validPrevious, options?.search),
          ).pipe(
            Effect.tap((entry) =>
              Effect.sync(() => {
                // Only write back if this link was not evicted/re-linked since this call started.
                if (
                  currentGeneration(link.environmentId) === initialGeneration &&
                  (searchKey.length === 0 || !entry.partial || validPrevious === undefined)
                ) {
                  cache.set(link.environmentId, entry);
                }
                Deferred.doneUnsafe(deferred, Exit.succeed(entry));
              }),
            ),
            Effect.onExit(() =>
              Effect.sync(() => {
                // Always complete the deferred on interruption/defect so waiting fibers never hang.
                Deferred.doneUnsafe(deferred, Exit.succeed(null));
                if (inFlight.get(flightKey) === deferred) {
                  inFlight.delete(flightKey);
                }
              }),
            ),
          );
        }),
      );
    return runAttempt();
  };

  const listPeerCatalogs: PeerModelCatalogService["Service"]["listPeerCatalogs"] = Effect.fn(
    "PeerModelCatalogService.listPeerCatalogs",
  )(function* (options) {
    if (peerLinks.disabled !== undefined) {
      cache.clear();
      return { environments: [] };
    }
    const stored = yield* peerLinks.listStored;
    const storedIds = new Set(stored.map((link) => link.environmentId));
    for (const cachedId of cache.keys()) {
      if (!storedIds.has(cachedId)) {
        cache.delete(cachedId);
      }
    }
    const filterIds =
      options?.environmentIds === undefined ? undefined : new Set(options.environmentIds);
    const selected = stored.filter(
      (link) => filterIds === undefined || filterIds.has(link.environmentId),
    );
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const resolved = yield* Effect.forEach(
      selected,
      (link) =>
        getOrFetchForLink(link, nowMs, options).pipe(
          Effect.map((entry): PeerModelCatalogEntry => ({
            environmentId: link.environmentId,
            label: entry.label,
            access: link.access,
            status: entry.status,
            ...(entry.partial ? { partial: true } : {}),
            providers: entry.providers,
            ...(entry.agents === undefined ? {} : { agents: entry.agents }),
            ...(entry.virtualModels === undefined ? {} : { virtualModels: entry.virtualModels }),
            ...(entry.availableMcpServers === undefined
              ? {}
              : { availableMcpServers: entry.availableMcpServers }),
            ...(entry.availableSkills === undefined
              ? {}
              : { availableSkills: entry.availableSkills }),
            fetchedAt: entry.fetchedAt,
          })),
        ),
      { concurrency: PEER_CATALOG_FETCH_CONCURRENCY },
    );
    return { environments: resolved };
  });

  const evict: PeerModelCatalogService["Service"]["evict"] = (environmentId) =>
    Effect.sync(() => {
      generationByEnv.set(environmentId, currentGeneration(environmentId) + 1);
      cache.delete(environmentId);
      const keyPrefix = `${encodeURIComponent(environmentId)}:`;
      for (const [key, deferred] of inFlight) {
        if (key.startsWith(keyPrefix)) {
          Deferred.doneUnsafe(deferred, Exit.succeed(null));
          inFlight.delete(key);
        }
      }
    });

  const start: PeerModelCatalogService["Service"]["start"] = Effect.gen(function* () {
    const events = [
      ...(peerLinks.linkInvalidations ? [peerLinks.linkInvalidations] : []),
      ...(peerLinks.linkEvents ? [peerLinks.linkEvents] : []),
    ];
    for (const stream of events) {
      yield* stream.pipe(
        Stream.runForEach((environmentId) => evict(environmentId)),
        Effect.forkScoped,
      );
    }
  });

  return PeerModelCatalogService.of({
    localCatalog,
    listPeerCatalogs,
    evict,
    start,
  });
});

export const layer = Layer.effect(PeerModelCatalogService, make);
