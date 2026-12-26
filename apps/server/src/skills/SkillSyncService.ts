import {
  compareSkillClocks,
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentId,
  isEnvironmentAllowedByPropagation,
  IsoDateTime,
  maxSkillDefinitionClock,
  mergeSkillDefinitions,
  SKILL_BLOB_MAX_BYTES,
  SkillDigest,
  SkillId,
  SkillManagerError,
  type PeerLink,
  type SkillClientSyncApplyInput,
  type SkillClientSyncApplyResult,
  type SkillDefinition,
  type SkillPropagationPolicy,
  type SkillSyncPayload,
  type SkillSyncResult,
  type SkillSyncRevocation,
  type SkillSyncSummaryItem,
  type SkillSyncSummaryResult,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { PEER_SYNC_SOURCE_HEADER } from "../peer/http.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SkillBlobTransfer from "./SkillBlobTransfer.ts";
import * as SkillManager from "./SkillManager.ts";
import * as SkillSyncStore from "./SkillSyncStore.ts";

const PeerSkillSyncApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

const PEER_SKILL_SYNC_TIMEOUT = Duration.seconds(15);
const PEER_SKILL_BLOB_TIMEOUT = Duration.seconds(60);
const PEER_SKILL_SYNC_RETRY_DELAYS = [
  Duration.seconds(3),
  Duration.seconds(10),
  Duration.seconds(30),
] as const;

export class SkillBlobForbiddenError extends Schema.TaggedError<
  SkillBlobForbiddenError,
  { readonly brand: unique symbol }
>()("SkillBlobForbiddenError", {
  skillId: SkillId,
  peerEnvironmentId: EnvironmentId,
}) {
  override get message(): string {
    return "This environment is not authorized to access the requested skill package.";
  }
}

export class SkillBlobNotFoundError extends Schema.TaggedError<
  SkillBlobNotFoundError,
  { readonly brand: unique symbol }
>()("SkillBlobNotFoundError", {
  skillId: SkillId,
  digest: SkillDigest,
}) {
  override get message(): string {
    return "The requested skill package version was not found on this environment.";
  }
}

class SkillBlobDownloadError extends Schema.TaggedError<
  SkillBlobDownloadError,
  { readonly brand: unique symbol }
>()("SkillBlobDownloadError", {
  skillId: SkillId,
  digest: SkillDigest,
  peerEnvironmentId: EnvironmentId,
  reason: Schema.Literals(["unexpected-status", "oversized", "empty"]),
  status: Schema.optional(Schema.Number),
  byteCount: Schema.optional(Schema.Number),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unexpected-status":
        return `Peer returned HTTP ${this.status ?? "unknown"} for skill package download.`;
      case "oversized":
        return `Peer skill package download exceeded ${SKILL_BLOB_MAX_BYTES} byte limit.`;
      case "empty":
        return "Peer returned an empty skill package body.";
    }
  }
}

export interface SkillSyncGossipOptions {
  readonly excludeEnvironmentId?: EnvironmentId | undefined;
  readonly previousPropagations?: ReadonlyMap<SkillId, SkillPropagationPolicy> | undefined;
}

const isAllowedForRemoteEnvironment = (
  policy: SkillPropagationPolicy,
  remoteEnvironmentId: EnvironmentId,
  trust: { readonly peerTrusted: boolean; readonly bridgeOptedIn: boolean },
): boolean => {
  if (policy.mode === "local-only") return false;
  return isEnvironmentAllowedByPropagation(policy, remoteEnvironmentId, trust);
};

const isAllowedForRemotePeer = (
  policy: SkillPropagationPolicy,
  peerEnvironmentId: EnvironmentId,
): boolean =>
  isAllowedForRemoteEnvironment(policy, peerEnvironmentId, {
    peerTrusted: true,
    bridgeOptedIn: false,
  });

const isAllowedForPeerSource = (
  policy: SkillPropagationPolicy,
  peerEnvironmentId: EnvironmentId,
  sourceEnvironmentVerified: boolean,
): boolean => {
  if (policy.mode === "local-only") return false;
  if (!sourceEnvironmentVerified && policy.mode === "selected-environments") {
    return false;
  }
  return isAllowedForRemotePeer(policy, peerEnvironmentId);
};

const filterInboundPeerDefinitions = (
  definitions: ReadonlyArray<SkillDefinition>,
  selfEnvId: EnvironmentId,
  localBeforeIds: ReadonlySet<SkillId>,
): ReadonlyArray<SkillDefinition> => {
  const selfTrust = { peerTrusted: true, bridgeOptedIn: false } as const;
  return definitions.filter((def) => {
    if (
      def.propagation.value.mode === "local-only" &&
      def.propagation.value.originEnvironmentId !== selfEnvId
    ) {
      return false;
    }
    if (def.deleted.value !== null && localBeforeIds.has(def.id)) {
      return true;
    }
    return isEnvironmentAllowedByPropagation(def.propagation.value, selfEnvId, selfTrust);
  });
};

const isDefinitionActiveOnSelf = (
  definition: SkillDefinition,
  selfEnvironmentId: EnvironmentId,
): boolean => {
  if (definition.deleted.value !== null) return false;
  if (
    !isEnvironmentAllowedByPropagation(definition.propagation.value, selfEnvironmentId, {
      peerTrusted: true,
      bridgeOptedIn: false,
    })
  ) {
    return false;
  }
  return (
    definition.scope.value.environments.mode === "all" ||
    definition.scope.value.environments.ids.includes(selfEnvironmentId)
  );
};

const hasPayloadChanges = (payload: SkillSyncPayload): boolean =>
  payload.definitions.length > 0 || (payload.revocations?.length ?? 0) > 0;

const isAuthorizationRejection = (cause: Cause.Cause<unknown>): boolean => {
  const err = Cause.squash(cause);
  if (!Predicate.isObject(err)) return false;
  const tag = (err as { readonly _tag?: unknown })._tag;
  return tag === "EnvironmentHttpForbiddenError" || tag === "EnvironmentHttpUnauthorizedError";
};

const isUnsupportedPeerRoute = (cause: Cause.Cause<unknown>): boolean => {
  const err = Cause.squash(cause);
  if (!Predicate.isObject(err)) return false;
  const record = err as {
    readonly _tag?: unknown;
    readonly status?: unknown;
    readonly response?: { readonly status?: unknown } | undefined;
  };
  if (record._tag === "EnvironmentHttpNotFoundError") return true;
  const status =
    typeof record.status === "number"
      ? record.status
      : typeof record.response?.status === "number"
        ? record.response.status
        : null;
  return status === 404 || status === 405 || status === 501;
};

const mergeRevocations = (
  base: ReadonlyArray<SkillSyncRevocation>,
  extra: ReadonlyArray<SkillSyncRevocation>,
  allowedDefinitions: ReadonlyArray<SkillDefinition>,
): ReadonlyArray<SkillSyncRevocation> => {
  const allowedById = new Map(allowedDefinitions.map((def) => [def.id, def] as const));
  const merged = new Map<SkillId, SkillSyncRevocation>();
  for (const rev of [...base, ...extra]) {
    const allowedDef = allowedById.get(rev.skillId);
    if (
      allowedDef !== undefined &&
      compareSkillClocks(allowedDef.propagation.clock, rev.clock) >= 0
    ) {
      continue;
    }
    const existing = merged.get(rev.skillId);
    if (existing === undefined || compareSkillClocks(rev.clock, existing.clock) > 0) {
      merged.set(rev.skillId, rev);
    }
  }
  return Array.from(merged.values()).sort((left, right) =>
    left.skillId < right.skillId ? -1 : left.skillId > right.skillId ? 1 : 0,
  );
};

const buildPeerFilteredPayload = (
  payload: SkillSyncPayload,
  peerEnvironmentId: EnvironmentId,
  previousPropagations: ReadonlyMap<SkillId, SkillPropagationPolicy> | undefined,
  revokedAt: IsoDateTime,
): SkillSyncPayload => {
  const allowedDefinitions: Array<SkillDefinition> = [];
  const derivedRevocations: Array<SkillSyncRevocation> = [];
  for (const def of payload.definitions) {
    if (isAllowedForRemotePeer(def.propagation.value, peerEnvironmentId)) {
      allowedDefinitions.push(def);
      continue;
    }
    const prevPolicy = previousPropagations?.get(def.id);
    if (prevPolicy !== undefined && isAllowedForRemotePeer(prevPolicy, peerEnvironmentId)) {
      derivedRevocations.push({
        skillId: def.id,
        clock: def.propagation.clock,
        revokedAt,
      });
    }
  }
  const revocations = mergeRevocations(
    payload.revocations ?? [],
    derivedRevocations,
    allowedDefinitions,
  );
  return {
    definitions: allowedDefinitions,
    ...(revocations.length > 0 ? { revocations } : {}),
  };
};

export class SkillSyncService extends Context.Service<
  SkillSyncService,
  {
    readonly syncWithPeer: (
      peerEnvironmentId: EnvironmentId,
      payload?: SkillSyncPayload,
    ) => Effect.Effect<void>;
    readonly gossip: (
      changed: SkillSyncPayload,
      options?: SkillSyncGossipOptions,
    ) => Effect.Effect<void>;
    readonly handlePeerSync: (
      payload: SkillSyncPayload,
      sourceEnvironmentId: EnvironmentId,
      options?: { readonly sourceEnvironmentVerified?: boolean | undefined },
    ) => Effect.Effect<SkillSyncResult, EnvironmentHttpForbiddenError | SkillManagerError>;
    readonly getClientSyncSummary: Effect.Effect<SkillSyncSummaryResult, SkillManagerError>;
    readonly applyClientSync: (
      input: SkillClientSyncApplyInput,
    ) => Effect.Effect<SkillClientSyncApplyResult, SkillManagerError>;
    readonly serveBlobForPeer: (
      skillId: SkillId,
      digest: SkillDigest,
      sourceEnvironmentId: EnvironmentId,
      options?: { readonly sourceEnvironmentVerified?: boolean | undefined },
    ) => Effect.Effect<
      Uint8Array,
      SkillBlobForbiddenError | SkillBlobNotFoundError | SkillManagerError
    >;
    readonly fetchBlobFromPeers: (
      skillId: SkillId,
      digest: SkillDigest,
      preferredPeerIds?: ReadonlyArray<EnvironmentId>,
    ) => Effect.Effect<boolean>;
    readonly materializeMissingSkills: (preferredPeerId?: EnvironmentId) => Effect.Effect<void>;
    readonly scheduleMaterialization: (preferredPeerId?: EnvironmentId) => Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/skills/SkillSyncService") {}

const make = Effect.gen(function* () {
  const skillManager = yield* SkillManager.SkillManager;
  const syncStore = yield* SkillSyncStore.SkillSyncStore;
  const blobTransfer = yield* SkillBlobTransfer.SkillBlobTransfer;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const peerLinks = yield* PeerLinks.PeerLinks;
  const httpClient = yield* PeerLinks.peerHttpClient;
  const scopedHttpClient = HttpClient.withScope(httpClient);

  const nowIso = DateTime.now.pipe(Effect.map((now) => IsoDateTime.make(DateTime.formatIso(now))));

  // Peer trust checks share the enclosing applyClientSync span.
  const isTrustedPeerEnvironment = Effect.fnUntraced(function* (
    sourceEnvironmentId: EnvironmentId | undefined,
  ) {
    if (sourceEnvironmentId === undefined || peerLinks.disabled !== undefined) {
      return false;
    }
    const linkOption = yield* peerLinks
      .get(sourceEnvironmentId)
      .pipe(Effect.orElseSucceed(() => Option.none<PeerLink>()));
    if (Option.isNone(linkOption) || linkOption.value.access !== "full-access") {
      return false;
    }
    const now = yield* DateTime.now;
    return DateTime.isGreaterThan(linkOption.value.expiresAt, now);
  });

  const pendingRevocationsByPeer = new Map<EnvironmentId, Map<SkillId, SkillSyncRevocation>>();
  const inFlightPeerDownloads = new Map<string, Deferred.Deferred<boolean>>();
  const inFlightMaterializations = new Map<string, Deferred.Deferred<boolean>>();

  const recordPendingRevocation = (
    peerEnvironmentId: EnvironmentId,
    revocation: SkillSyncRevocation,
  ) => {
    let map = pendingRevocationsByPeer.get(peerEnvironmentId);
    if (map === undefined) {
      map = new Map<SkillId, SkillSyncRevocation>();
      pendingRevocationsByPeer.set(peerEnvironmentId, map);
    }
    const existing = map.get(revocation.skillId);
    if (existing === undefined || compareSkillClocks(revocation.clock, existing.clock) > 0) {
      map.set(revocation.skillId, revocation);
    }
  };

  const clearDeliveredRevocations = (
    peerEnvironmentId: EnvironmentId,
    delivered: ReadonlyArray<SkillSyncRevocation>,
  ) => {
    const map = pendingRevocationsByPeer.get(peerEnvironmentId);
    if (map === undefined) return;
    for (const rev of delivered) {
      const stored = map.get(rev.skillId);
      if (stored !== undefined && compareSkillClocks(stored.clock, rev.clock) <= 0) {
        map.delete(rev.skillId);
      }
    }
    if (map.size === 0) {
      pendingRevocationsByPeer.delete(peerEnvironmentId);
    }
  };

  const clearStalePendingRevocationForAllowed = (
    peerEnvironmentId: EnvironmentId,
    definition: SkillDefinition,
  ) => {
    const map = pendingRevocationsByPeer.get(peerEnvironmentId);
    if (map === undefined) return;
    const stored = map.get(definition.id);
    if (
      stored !== undefined &&
      compareSkillClocks(definition.propagation.clock, stored.clock) >= 0
    ) {
      map.delete(definition.id);
      if (map.size === 0) {
        pendingRevocationsByPeer.delete(peerEnvironmentId);
      }
    }
  };

  // Single-flight deduplication per (skillId, digest) so concurrent sync triggers never duplicate downloads.
  const runSingleFlight = (
    registry: Map<string, Deferred.Deferred<boolean>>,
    key: string,
    work: Effect.Effect<boolean>,
  ): Effect.Effect<boolean> =>
    Effect.uninterruptibleMask((restore) => {
      const existing = registry.get(key);
      if (existing !== undefined) {
        return restore(Deferred.await(existing));
      }
      const deferred = Deferred.makeUnsafe<boolean>();
      registry.set(key, deferred);
      return restore(work).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logDebug("Single-flight skill materialization failed", { key, cause }).pipe(
              Effect.as(false),
            ),
        ),
        Effect.tap((result) => Deferred.succeed(deferred, result)),
        Effect.onInterrupt(() => Deferred.succeed(deferred, false).pipe(Effect.ignore)),
        Effect.ensuring(
          Effect.sync(() => {
            if (registry.get(key) === deferred) {
              registry.delete(key);
            }
          }),
        ),
      );
    });

  const cancelResponseBody = (response: HttpClientResponse.HttpClientResponse) =>
    Option.match(HttpClientResponse.toWeb(response), {
      onNone: () => Effect.void,
      onSome: (webResponse) =>
        webResponse.body === null || webResponse.bodyUsed
          ? Effect.void
          : Effect.promise(() => webResponse.body!.cancel().catch(() => undefined)),
    });

  const downloadPeerBlob = Effect.fn("SkillSyncService.downloadPeerBlob")(function* (
    peerEnvironmentId: EnvironmentId,
    peer: PeerLinks.ResolvedPeerLink,
    selfEnvId: EnvironmentId,
    skillId: SkillId,
    digest: SkillDigest,
  ) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const request = HttpClientRequest.get(
          `/peer/skills/blob/${encodeURIComponent(skillId)}/${encodeURIComponent(digest)}`,
        ).pipe(
          HttpClientRequest.prependUrl(peer.url),
          HttpClientRequest.setHeaders({
            ...PeerLinks.peerAuthHeaders(peer),
            [PEER_SYNC_SOURCE_HEADER]: selfEnvId,
          }),
        );
        const response = yield* scopedHttpClient.execute(request);
        if (response.status !== 200) {
          yield* cancelResponseBody(response);
          if (response.status === 401 || response.status === 403) {
            return yield* new SkillBlobForbiddenError({ skillId, peerEnvironmentId });
          }
          if (response.status === 404) {
            return yield* new SkillBlobNotFoundError({ skillId, digest });
          }
          return yield* new SkillBlobDownloadError({
            skillId,
            digest,
            peerEnvironmentId,
            reason: "unexpected-status",
            status: response.status,
          });
        }

        const rawContentLength = response.headers["content-length"];
        if (rawContentLength !== undefined) {
          const trimmed = rawContentLength.trim();
          if (/^\d+$/.test(trimmed)) {
            const declaredBytes = Number(trimmed);
            if (declaredBytes > SKILL_BLOB_MAX_BYTES) {
              yield* cancelResponseBody(response);
              return yield* new SkillBlobDownloadError({
                skillId,
                digest,
                peerEnvironmentId,
                reason: "oversized",
                byteCount: declaredBytes,
              });
            }
          }
        }

        const chunks: Array<Uint8Array> = [];
        let totalBytes = 0;
        yield* response.stream.pipe(
          Stream.runForEach((chunk) => {
            totalBytes += chunk.byteLength;
            if (totalBytes > SKILL_BLOB_MAX_BYTES) {
              return Effect.fail(
                new SkillBlobDownloadError({
                  skillId,
                  digest,
                  peerEnvironmentId,
                  reason: "oversized",
                  byteCount: totalBytes,
                }),
              );
            }
            if (chunk.byteLength > 0) {
              chunks.push(chunk);
            }
            return Effect.void;
          }),
        );
        if (totalBytes === 0) {
          return yield* new SkillBlobDownloadError({
            skillId,
            digest,
            peerEnvironmentId,
            reason: "empty",
          });
        }
        if (chunks.length === 1) {
          return chunks[0]!;
        }
        const assembled = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          assembled.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return assembled;
      }),
    ).pipe(Effect.timeout(PEER_SKILL_BLOB_TIMEOUT));
  });

  const fetchBlobFromPeers: SkillSyncService["Service"]["fetchBlobFromPeers"] = Effect.fn(
    "SkillSyncService.fetchBlobFromPeers",
  )(function* (skillId, digest, preferredPeerIds) {
    if (peerLinks.disabled !== undefined) return false;
    const key = `${skillId}\0${digest}`;
    return yield* runSingleFlight(
      inFlightPeerDownloads,
      key,
      Effect.gen(function* () {
        const [selfEnvId, definition] = yield* Effect.all([
          environment.getEnvironmentId,
          syncStore.getDefinition(skillId).pipe(Effect.orElseSucceed(() => null)),
        ]);
        if (
          definition === null ||
          definition.propagation.value.mode === "local-only" ||
          !isDefinitionActiveOnSelf(definition, selfEnvId)
        ) {
          return false;
        }
        const peerNames = yield* peerLinks.names.pipe(Effect.orElseSucceed(() => []));
        const candidates: Array<EnvironmentId> = [];
        const seen = new Set<EnvironmentId>([selfEnvId]);
        for (const candidate of [
          ...(preferredPeerIds ?? []),
          ...peerNames.map((entry) => entry.environmentId),
        ]) {
          if (seen.has(candidate)) continue;
          seen.add(candidate);
          // Never probe a peer that is not allowed by this skill's propagation policy.
          if (!isAllowedForRemotePeer(definition.propagation.value, candidate)) continue;
          candidates.push(candidate);
        }

        for (const peerEnvironmentId of candidates) {
          const resolved = yield* peerLinks.resolve(peerEnvironmentId).pipe(
            Effect.tapError((cause) =>
              Effect.logDebug("Could not resolve peer for skill blob transfer", {
                peerEnvironmentId,
                skillId,
                digest,
                cause,
              }),
            ),
            Effect.option,
          );
          if (resolved._tag === "None") continue;
          const peer = resolved.value;
          if (peer.link !== undefined && peer.link.access !== "full-access") continue;
          if (peer.capabilities !== undefined && peer.capabilities.skillSync !== true) continue;

          const downloaded = yield* downloadPeerBlob(
            peerEnvironmentId,
            peer,
            selfEnvId,
            skillId,
            digest,
          ).pipe(
            Effect.tapError((cause) =>
              Effect.logDebug("Peer skill blob download failed", {
                peerEnvironmentId,
                skillId,
                digest,
                cause,
              }),
            ),
            Effect.option,
          );
          if (downloaded._tag === "None") continue;

          const latestDef = yield* syncStore
            .getDefinition(skillId)
            .pipe(Effect.orElseSucceed(() => null));
          if (latestDef === null || !isDefinitionActiveOnSelf(latestDef, selfEnvId)) {
            return false;
          }

          const imported = yield* blobTransfer
            .importBlob({
              skillId,
              digest,
              bytes: downloaded.value,
            })
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("Rejected invalid skill blob received from peer", {
                  peerEnvironmentId,
                  skillId,
                  digest,
                  cause,
                }),
              ),
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
          if (imported) {
            return true;
          }
        }
        return false;
      }),
    );
  });

  const materializeSkillVersion = Effect.fn("SkillSyncService.materializeSkillVersion")(function* (
    skillId: SkillId,
    digest: SkillDigest,
    preferredPeerId: EnvironmentId | undefined,
  ) {
    const key = `${skillId}\0${digest}`;
    return yield* runSingleFlight(
      inFlightMaterializations,
      key,
      Effect.gen(function* () {
        // Priority 1: reuse locally verified version if already present on disk.
        const localHit = yield* skillManager
          .tryActivateLocalVersion({ skillId, digest })
          .pipe(Effect.orElseSucceed(() => false));
        if (localHit) return true;

        // Priority 2: pull from a portable enabled upstream source and verify exact digest match.
        const fromSource = yield* skillManager
          .tryMaterializeFromSource({ skillId, digest })
          .pipe(
            Effect.orElseSucceed(() => ({ materialized: false, reason: "fetch-failed" }) as const),
          );
        if (fromSource.materialized) return true;

        // Priority 3: transfer directly from an authorized online peer and verify digest.
        return yield* fetchBlobFromPeers(
          skillId,
          digest,
          preferredPeerId !== undefined ? [preferredPeerId] : undefined,
        );
      }),
    );
  });

  const materializeMissingSkills: SkillSyncService["Service"]["materializeMissingSkills"] =
    Effect.fn("SkillSyncService.materializeMissingSkills")(function* (preferredPeerId) {
      const [selfEnvId, definitions, installations] = yield* Effect.all([
        environment.getEnvironmentId,
        syncStore.listDefinitions.pipe(Effect.orElseSucceed(() => [])),
        syncStore.listInstallations.pipe(Effect.orElseSucceed(() => [])),
      ]);
      const installationBySkillId = new Map(
        installations.map((inst) => [inst.skillId, inst] as const),
      );
      const targets: Array<{ readonly skillId: SkillId; readonly digest: SkillDigest }> = [];
      for (const def of definitions) {
        if (!isDefinitionActiveOnSelf(def, selfEnvId)) continue;
        const desiredDigest = def.desiredRelease.value.digest;
        const inst = installationBySkillId.get(def.id);
        if (inst !== undefined) {
          if (inst.status === "metadata-only" || inst.status === "not-in-scope") {
            continue;
          }
          if (
            inst.status === "installed" &&
            inst.installedDigest === desiredDigest &&
            inst.localVersions.includes(desiredDigest)
          ) {
            continue;
          }
          if (
            (inst.status === "local-modified" || inst.status === "version-conflict") &&
            inst.localVersions.includes(desiredDigest)
          ) {
            continue;
          }
        }
        targets.push({ skillId: def.id, digest: desiredDigest });
      }
      if (targets.length === 0) return;
      yield* Effect.forEach(
        targets,
        (target) => materializeSkillVersion(target.skillId, target.digest, preferredPeerId),
        { concurrency: 2, discard: true },
      );
    });

  const materializationWorker = yield* makeDrainableWorker(
    (preferredPeerId: EnvironmentId | undefined) => materializeMissingSkills(preferredPeerId),
  );

  const scheduleMaterialization: SkillSyncService["Service"]["scheduleMaterialization"] = (
    preferredPeerId,
  ) => materializationWorker.enqueue(preferredPeerId);

  const getClientSyncSummary: SkillSyncService["Service"]["getClientSyncSummary"] = Effect.gen(
    function* () {
      const [environmentId, definitions, settings] = yield* Effect.all([
        environment.getEnvironmentId,
        syncStore.listDefinitions,
        serverSettings.getSettings.pipe(
          Effect.mapError(
            (cause) =>
              new SkillManagerError({
                operation: "skills.syncSummary",
                reason: "io",
                cause,
              }),
          ),
        ),
      ]);
      const items = definitions
        .filter((definition) => definition.propagation.value.mode !== "local-only")
        .map((definition): SkillSyncSummaryItem => ({
          skillId: definition.id,
          maxClock: maxSkillDefinitionClock(definition),
          desiredDigest: definition.desiredRelease.value.digest,
          deletedAt: definition.deleted.value,
        }));
      return {
        environmentId,
        items,
        skillSyncBridgeOptIn: settings.skillSyncBridgeOptIn,
      } satisfies SkillSyncSummaryResult;
    },
  ).pipe(Effect.withSpan("SkillSyncService.getClientSyncSummary"));

  const applyClientSync: SkillSyncService["Service"]["applyClientSync"] = Effect.fn(
    "SkillSyncService.applyClientSync",
  )(function* (input) {
    const selfEnvId = yield* environment.getEnvironmentId;
    if (input.sourceEnvironmentId !== undefined && input.sourceEnvironmentId === selfEnvId) {
      return yield* new SkillManagerError({
        operation: "skills.syncApply",
        reason: "conflict",
        diagnostics: "Source environment cannot match the target environment for skill sync.",
      });
    }
    const [selfBridgeOptedIn, sourceIsTrustedPeer, localBefore] = yield* Effect.all([
      serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.skillSyncBridgeOptIn),
        Effect.mapError(
          (cause) =>
            new SkillManagerError({
              operation: "skills.syncApply",
              reason: "io",
              cause,
            }),
        ),
      ),
      isTrustedPeerEnvironment(input.sourceEnvironmentId),
      syncStore.listDefinitions,
    ]);

    const localBeforeIds = new Set(localBefore.map((def) => def.id));
    const selfTrust = {
      peerTrusted: sourceIsTrustedPeer,
      bridgeOptedIn: selfBridgeOptedIn,
    } as const;
    const acceptedDefinitions = input.definitions.filter((def) => {
      if (
        def.propagation.value.mode === "local-only" &&
        def.propagation.value.originEnvironmentId !== selfEnvId
      ) {
        return false;
      }
      if (def.deleted.value !== null && localBeforeIds.has(def.id)) {
        return true;
      }
      return isEnvironmentAllowedByPropagation(def.propagation.value, selfEnvId, selfTrust);
    });

    const applied = yield* skillManager.applyRemoteDefinitions({
      definitions: acceptedDefinitions,
      ...(input.revocations !== undefined ? { revocations: input.revocations } : {}),
      ...(input.sourceEnvironmentId !== undefined
        ? { sourcePeerEnvironmentId: input.sourceEnvironmentId }
        : {}),
    });

    const sourceEnvironmentId = input.sourceEnvironmentId;
    const remoteTrust = {
      peerTrusted: sourceIsTrustedPeer,
      bridgeOptedIn: input.sourceBridgeOptedIn === true,
    } as const;
    const isAllowedOutbound = (policy: SkillPropagationPolicy): boolean => {
      if (sourceEnvironmentId !== undefined) {
        return isAllowedForRemoteEnvironment(policy, sourceEnvironmentId, remoteTrust);
      }
      // Without a declared target environment, fail closed on local-only and allow-listed skills.
      if (policy.mode === "local-only" || policy.mode === "selected-environments") {
        return false;
      }
      return remoteTrust.peerTrusted || remoteTrust.bridgeOptedIn;
    };

    const snapshotDefinitions = applied.merged.filter((def) =>
      isAllowedOutbound(def.propagation.value),
    );
    const changedDefinitions = applied.changed.filter((def) =>
      isAllowedOutbound(def.propagation.value),
    );

    let snapshotRevocations: ReadonlyArray<SkillSyncRevocation> = [];
    if (sourceEnvironmentId !== undefined) {
      const timestamp = yield* nowIso;
      const mergedById = new Map(applied.merged.map((def) => [def.id, def] as const));
      const offlineRevocations: Array<SkillSyncRevocation> = [];
      for (const incomingDef of input.definitions) {
        const mergedDef = mergedById.get(incomingDef.id);
        // Only emit destructive revocations when propagation policy itself excludes the caller
        // (local-only or selected-environments without caller), never merely because trusted-all opt-in is false.
        if (
          mergedDef !== undefined &&
          !isAllowedForRemotePeer(mergedDef.propagation.value, sourceEnvironmentId)
        ) {
          offlineRevocations.push({
            skillId: mergedDef.id,
            clock: mergedDef.propagation.clock,
            revokedAt: timestamp,
          });
        }
      }
      const pendingForSource = Array.from(
        pendingRevocationsByPeer.get(sourceEnvironmentId)?.values() ?? [],
      );
      const policyAllowedDefinitions = applied.merged.filter((def) =>
        isAllowedForRemotePeer(def.propagation.value, sourceEnvironmentId),
      );
      snapshotRevocations = mergeRevocations(
        offlineRevocations,
        pendingForSource,
        policyAllowedDefinitions,
      );
      if (pendingForSource.length > 0) {
        clearDeliveredRevocations(sourceEnvironmentId, pendingForSource);
      }
    }

    if (applied.changed.length > 0 || acceptedDefinitions.length > 0) {
      yield* scheduleMaterialization(input.sourceEnvironmentId);
    }
    return {
      changed: { definitions: changedDefinitions },
      snapshot: {
        definitions: snapshotDefinitions,
        ...(snapshotRevocations.length > 0 ? { revocations: snapshotRevocations } : {}),
      },
      conflicts: applied.conflicts,
      revokedSkillIds: applied.revokedSkillIds,
      clockSkewWarnings: applied.clockSkewWarnings,
    } satisfies SkillClientSyncApplyResult;
  });

  const handlePeerSync: SkillSyncService["Service"]["handlePeerSync"] = Effect.fn(
    "SkillSyncService.handlePeerSync",
  )(function* (payload, sourceEnvironmentId, options) {
    const selfEnvId = yield* environment.getEnvironmentId;
    if (sourceEnvironmentId === selfEnvId) {
      return yield* new EnvironmentHttpForbiddenError({
        message: "Source environment cannot match the target environment for skill sync.",
      });
    }
    const sourceEnvironmentVerified = options?.sourceEnvironmentVerified ?? true;
    const localBefore = yield* syncStore.listDefinitions;
    const localBeforeIds = new Set(localBefore.map((def) => def.id));
    const acceptedDefinitions = filterInboundPeerDefinitions(
      payload.definitions,
      selfEnvId,
      localBeforeIds,
    );
    const applied = yield* skillManager.applyRemoteDefinitions({
      definitions: acceptedDefinitions,
      revocations: payload.revocations,
      ...(sourceEnvironmentVerified ? { sourcePeerEnvironmentId: sourceEnvironmentId } : {}),
    });
    const timestamp = yield* nowIso;
    const mergedById = new Map(applied.merged.map((def) => [def.id, def] as const));

    const snapshotDefinitions = applied.merged.filter((def) =>
      isAllowedForPeerSource(def.propagation.value, sourceEnvironmentId, sourceEnvironmentVerified),
    );
    const changedDefinitions = applied.changed.filter((def) =>
      isAllowedForPeerSource(def.propagation.value, sourceEnvironmentId, sourceEnvironmentVerified),
    );

    // Offline revocation convergence: revoke any definition the peer still holds that is no longer authorized for it.
    // For unverified legacy tokens, only revoke local-only skills and never inspect or clear per-peer revocation queues.
    const offlineRevocations: Array<SkillSyncRevocation> = [];
    for (const incomingDef of payload.definitions) {
      const mergedDef = mergedById.get(incomingDef.id);
      if (mergedDef === undefined) continue;
      const shouldRevoke = sourceEnvironmentVerified
        ? !isAllowedForRemotePeer(mergedDef.propagation.value, sourceEnvironmentId)
        : mergedDef.propagation.value.mode === "local-only";
      if (shouldRevoke) {
        offlineRevocations.push({
          skillId: mergedDef.id,
          clock: mergedDef.propagation.clock,
          revokedAt: timestamp,
        });
      }
    }

    const pendingForSource = sourceEnvironmentVerified
      ? Array.from(pendingRevocationsByPeer.get(sourceEnvironmentId)?.values() ?? [])
      : [];
    const snapshotRevocations = mergeRevocations(
      offlineRevocations,
      pendingForSource,
      snapshotDefinitions,
    );
    if (sourceEnvironmentVerified && pendingForSource.length > 0) {
      clearDeliveredRevocations(sourceEnvironmentId, pendingForSource);
    }

    if (applied.changed.length > 0) {
      yield* materializationWorker.enqueue(
        sourceEnvironmentVerified ? sourceEnvironmentId : undefined,
      );
    }

    return {
      changed: { definitions: changedDefinitions },
      snapshot: {
        definitions: snapshotDefinitions,
        ...(snapshotRevocations.length > 0 ? { revocations: snapshotRevocations } : {}),
      },
    } satisfies SkillSyncResult;
  });

  const serveBlobForPeer: SkillSyncService["Service"]["serveBlobForPeer"] = Effect.fn(
    "SkillSyncService.serveBlobForPeer",
  )(function* (skillId, digest, sourceEnvironmentId, options) {
    const selfEnvId = yield* environment.getEnvironmentId;
    if (sourceEnvironmentId === selfEnvId) {
      return yield* new SkillBlobForbiddenError({
        skillId,
        peerEnvironmentId: sourceEnvironmentId,
      });
    }
    const sourceEnvironmentVerified = options?.sourceEnvironmentVerified ?? true;
    const definition = yield* syncStore.getDefinition(skillId);
    if (
      definition === null ||
      definition.deleted.value !== null ||
      !isAllowedForPeerSource(
        definition.propagation.value,
        sourceEnvironmentId,
        sourceEnvironmentVerified,
      )
    ) {
      return yield* new SkillBlobForbiddenError({
        skillId,
        peerEnvironmentId: sourceEnvironmentId,
      });
    }
    return yield* blobTransfer.encodeBlob({ skillId, digest }).pipe(
      Effect.catchTags({
        SkillManagerError: (error) =>
          error.reason === "not-found"
            ? Effect.fail(new SkillBlobNotFoundError({ skillId, digest }))
            : Effect.fail(error),
      }),
    );
  });

  const syncWithPeerOutcome = Effect.fn("SkillSyncService.syncWithPeerOutcome")(function* (
    peerEnvironmentId: EnvironmentId,
    payload: SkillSyncPayload | undefined,
    allowFollowUp: boolean,
  ): Effect.fn.Return<"synced" | "skipped" | "rejected" | "failed"> {
    if (peerLinks.disabled !== undefined) {
      return "skipped";
    }
    let peerSupportsSkillSync: boolean | undefined;
    return yield* Effect.gen(function* () {
      const [resolved, self] = yield* Effect.all([
        peerLinks.resolve(peerEnvironmentId),
        environment.getDescriptor,
      ]);
      // Fenced / read-only links cannot mutate a peer's skills; skip outbound write sync.
      if (resolved.link !== undefined && resolved.link.access !== "full-access") {
        return "skipped" as const;
      }
      peerSupportsSkillSync = resolved.capabilities?.skillSync;
      if (resolved.capabilities !== undefined && resolved.capabilities.skillSync !== true) {
        yield* Effect.logDebug("Peer does not advertise skillSync capability; skipping", {
          peerEnvironmentId,
        });
        return "skipped" as const;
      }

      const timestamp = yield* nowIso;
      const pendingForPeer = Array.from(
        pendingRevocationsByPeer.get(peerEnvironmentId)?.values() ?? [],
      );
      let outbound: SkillSyncPayload;
      if (payload !== undefined) {
        const filtered = buildPeerFilteredPayload(payload, peerEnvironmentId, undefined, timestamp);
        const revocations = mergeRevocations(
          filtered.revocations ?? [],
          pendingForPeer,
          filtered.definitions,
        );
        outbound = {
          definitions: filtered.definitions,
          ...(revocations.length > 0 ? { revocations } : {}),
        };
        if (hasPayloadChanges(payload) && !hasPayloadChanges(outbound)) {
          return "skipped" as const;
        }
      } else {
        const localDefinitions = yield* syncStore.listDefinitions;
        const allowedDefinitions = localDefinitions.filter((def) =>
          isAllowedForRemotePeer(def.propagation.value, peerEnvironmentId),
        );
        const revocations = mergeRevocations([], pendingForPeer, allowedDefinitions);
        outbound = {
          definitions: allowedDefinitions,
          ...(revocations.length > 0 ? { revocations } : {}),
        };
      }

      const authHeaders = {
        ...PeerLinks.peerAuthHeaders(resolved),
        [PEER_SYNC_SOURCE_HEADER]: self.environmentId,
      };
      const client = yield* HttpApiClient.make(PeerSkillSyncApi, {
        baseUrl: resolved.url,
        transformClient: HttpClient.mapRequest((request) =>
          HttpClientRequest.setHeaders(request, authHeaders),
        ),
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));

      const response = yield* client.peerLink
        .skillsSync({
          headers: {},
          payload: outbound,
        })
        .pipe(Effect.timeout(PEER_SKILL_SYNC_TIMEOUT));
      if (outbound.revocations !== undefined && outbound.revocations.length > 0) {
        clearDeliveredRevocations(peerEnvironmentId, outbound.revocations);
      }
      yield* peerLinks.recordOutcome(peerEnvironmentId, { error: null }).pipe(Effect.ignore);

      if (hasPayloadChanges(response.snapshot)) {
        const localBeforeResponse = yield* syncStore.listDefinitions;
        const acceptedResponseDefs = filterInboundPeerDefinitions(
          response.snapshot.definitions,
          self.environmentId,
          new Set(localBeforeResponse.map((def) => def.id)),
        );
        const applied = yield* skillManager.applyRemoteDefinitions({
          definitions: acceptedResponseDefs,
          revocations: response.snapshot.revocations,
          sourcePeerEnvironmentId: peerEnvironmentId,
        });
        if (applied.changed.length > 0 || acceptedResponseDefs.length > 0) {
          yield* materializationWorker.enqueue(peerEnvironmentId);
        }
      }

      if (allowFollowUp) {
        const localAfter = yield* syncStore.listDefinitions;
        const localAfterById = new Map(localAfter.map((def) => [def.id, def] as const));
        const localAfterForPeer = localAfter.filter((def) =>
          isAllowedForRemotePeer(def.propagation.value, peerEnvironmentId),
        );
        const peerMissingDefs = mergeSkillDefinitions(
          response.snapshot.definitions,
          localAfterForPeer,
        ).changed;

        // Symmetric offline revocation: if peer still sent a definition we already revoked for it, push the revocation back.
        const followUpTimestamp = yield* nowIso;
        const symmetricRevocations: Array<SkillSyncRevocation> = [];
        for (const remoteDef of response.snapshot.definitions) {
          const mergedDef = localAfterById.get(remoteDef.id);
          if (
            mergedDef !== undefined &&
            !isAllowedForRemotePeer(mergedDef.propagation.value, peerEnvironmentId)
          ) {
            symmetricRevocations.push({
              skillId: mergedDef.id,
              clock: mergedDef.propagation.clock,
              revokedAt: followUpTimestamp,
            });
          }
        }
        const remainingPending = Array.from(
          pendingRevocationsByPeer.get(peerEnvironmentId)?.values() ?? [],
        );
        const followUpRevocations = mergeRevocations(
          symmetricRevocations,
          remainingPending,
          localAfterForPeer,
        );
        if (peerMissingDefs.length > 0 || followUpRevocations.length > 0) {
          const followUpPayload: SkillSyncPayload = {
            definitions: peerMissingDefs,
            ...(followUpRevocations.length > 0 ? { revocations: followUpRevocations } : {}),
          };
          const followUpResponse = yield* client.peerLink
            .skillsSync({
              headers: {},
              payload: followUpPayload,
            })
            .pipe(Effect.timeout(PEER_SKILL_SYNC_TIMEOUT));
          if (followUpRevocations.length > 0) {
            clearDeliveredRevocations(peerEnvironmentId, followUpRevocations);
          }
          if (hasPayloadChanges(followUpResponse.snapshot)) {
            const localBeforeFollowUp = yield* syncStore.listDefinitions;
            const acceptedFollowUpDefs = filterInboundPeerDefinitions(
              followUpResponse.snapshot.definitions,
              self.environmentId,
              new Set(localBeforeFollowUp.map((def) => def.id)),
            );
            const followUpApplied = yield* skillManager.applyRemoteDefinitions({
              definitions: acceptedFollowUpDefs,
              revocations: followUpResponse.snapshot.revocations,
              sourcePeerEnvironmentId: peerEnvironmentId,
            });
            if (followUpApplied.changed.length > 0) {
              yield* materializationWorker.enqueue(peerEnvironmentId);
            }
          }
        }
      }
      return "synced" as const;
    }).pipe(
      Effect.catchCause((cause) => {
        if (isAuthorizationRejection(cause)) {
          return Effect.logDebug("Peer skill sync refused by authorization/policy", {
            peerEnvironmentId,
            cause,
          }).pipe(Effect.as("rejected" as const));
        }
        if (peerSupportsSkillSync !== true && isUnsupportedPeerRoute(cause)) {
          return Effect.logDebug("Peer does not support skill sync route yet; skipping", {
            peerEnvironmentId,
          }).pipe(Effect.as("skipped" as const));
        }
        return peerLinks
          .recordOutcome(peerEnvironmentId, { error: Cause.pretty(cause).slice(0, 240) })
          .pipe(
            Effect.ignore,
            Effect.andThen(Effect.logDebug("Peer skill sync failed", { peerEnvironmentId, cause })),
            Effect.as("failed" as const),
          );
      }),
    );
  });

  const syncWithPeer: SkillSyncService["Service"]["syncWithPeer"] = (peerEnvironmentId, payload) =>
    syncWithPeerOutcome(peerEnvironmentId, payload, true).pipe(Effect.asVoid);

  const gossip: SkillSyncService["Service"]["gossip"] = Effect.fn("SkillSyncService.gossip")(
    function* (changed, options) {
      if (!hasPayloadChanges(changed) || peerLinks.disabled !== undefined) return;
      const peers = yield* peerLinks.names.pipe(Effect.orElseSucceed(() => []));
      const targets = peers.filter((peer) => peer.environmentId !== options?.excludeEnvironmentId);
      if (targets.length === 0) return;
      const timestamp = yield* nowIso;
      yield* Effect.forEach(
        targets,
        (peer) => {
          const peerPayload = buildPeerFilteredPayload(
            changed,
            peer.environmentId,
            options?.previousPropagations,
            timestamp,
          );
          for (const def of peerPayload.definitions) {
            clearStalePendingRevocationForAllowed(peer.environmentId, def);
          }
          for (const rev of peerPayload.revocations ?? []) {
            recordPendingRevocation(peer.environmentId, rev);
          }
          if (!hasPayloadChanges(peerPayload)) return Effect.void;
          return syncWithPeer(peer.environmentId, peerPayload);
        },
        { concurrency: 4, discard: true },
      );
    },
  );

  const start: SkillSyncService["Service"]["start"] = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const inFlightPeers = new Set<EnvironmentId>();
    const dirtyPeers = new Set<EnvironmentId>();
    const retryAttemptByPeer = new Map<EnvironmentId, number>();

    const schedulePeerSync = Effect.fn("SkillSyncService.schedulePeerSync")(function* (
      peerEnvironmentId: EnvironmentId,
      resetRetries: boolean,
    ) {
      if (peerLinks.disabled !== undefined) return;
      if (resetRetries) {
        retryAttemptByPeer.delete(peerEnvironmentId);
      }
      if (inFlightPeers.has(peerEnvironmentId)) {
        dirtyPeers.add(peerEnvironmentId);
        return;
      }
      inFlightPeers.add(peerEnvironmentId);
      yield* Effect.gen(function* () {
        try {
          while (true) {
            dirtyPeers.delete(peerEnvironmentId);
            const outcome = yield* syncWithPeerOutcome(peerEnvironmentId, undefined, true);
            if (outcome === "synced" || outcome === "skipped" || outcome === "rejected") {
              retryAttemptByPeer.delete(peerEnvironmentId);
              if (!dirtyPeers.has(peerEnvironmentId)) break;
              continue;
            }
            const attempt = retryAttemptByPeer.get(peerEnvironmentId) ?? 0;
            const delay = PEER_SKILL_SYNC_RETRY_DELAYS[attempt];
            if (delay === undefined) {
              retryAttemptByPeer.delete(peerEnvironmentId);
              break;
            }
            retryAttemptByPeer.set(peerEnvironmentId, attempt + 1);
            yield* Effect.sleep(delay);
          }
        } finally {
          inFlightPeers.delete(peerEnvironmentId);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("Peer skill sync worker stopped", { peerEnvironmentId, cause }),
        ),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    });

    const scheduleGossip = Effect.fn("SkillSyncService.scheduleGossip")(function* (
      event: SkillManager.SkillSyncDeltaEvent,
    ) {
      if (!hasPayloadChanges(event.changed) || peerLinks.disabled !== undefined) return;
      const peers = yield* peerLinks.names.pipe(Effect.orElseSucceed(() => []));
      const timestamp = yield* nowIso;
      for (const peer of peers) {
        if (peer.environmentId === event.sourcePeerEnvironmentId) continue;
        const peerPayload = buildPeerFilteredPayload(
          event.changed,
          peer.environmentId,
          event.previousPropagations,
          timestamp,
        );
        for (const def of peerPayload.definitions) {
          clearStalePendingRevocationForAllowed(peer.environmentId, def);
        }
        for (const rev of peerPayload.revocations ?? []) {
          recordPendingRevocation(peer.environmentId, rev);
        }
        if (!hasPayloadChanges(peerPayload)) continue;
        yield* schedulePeerSync(peer.environmentId, false);
      }
    });

    yield* skillManager.syncChanges.pipe(
      Stream.runForEach(scheduleGossip),
      Effect.catchCause((cause) => Effect.logDebug("Skill sync gossip stream stopped", { cause })),
      Effect.forkScoped,
    );
    if (peerLinks.linkEvents !== undefined) {
      yield* peerLinks.linkEvents.pipe(
        Stream.runForEach((peerEnvironmentId) =>
          schedulePeerSync(peerEnvironmentId, true).pipe(
            Effect.andThen(materializationWorker.enqueue(peerEnvironmentId)),
          ),
        ),
        Effect.catchCause((cause) => Effect.logDebug("Skill sync link stream stopped", { cause })),
        Effect.forkScoped,
      );
    }
    yield* peerLinks.names.pipe(
      Effect.flatMap((peers) =>
        Effect.forEach(peers, (peer) => schedulePeerSync(peer.environmentId, true), {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
      Effect.andThen(materializationWorker.enqueue(undefined)),
      Effect.catchCause((cause) => Effect.logDebug("Initial peer skill sync failed", { cause })),
      Effect.forkScoped,
    );
  });

  return SkillSyncService.of({
    syncWithPeer,
    gossip,
    handlePeerSync,
    getClientSyncSummary,
    applyClientSync,
    serveBlobForPeer,
    fetchBlobFromPeers,
    materializeMissingSkills,
    scheduleMaterialization,
    drain: materializationWorker.drain,
    start,
  });
});

export const layer = Layer.effect(SkillSyncService, make);
