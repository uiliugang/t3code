import {
  EnvironmentHttpApi,
  mergeTagRegistries,
  type EnvironmentId,
  type TagSyncPayload,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { PEER_TAG_SYNC_SOURCE_HEADER } from "../peer/http.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as TagService from "./TagService.ts";

const PeerTagSyncApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

const PEER_TAG_SYNC_TIMEOUT = Duration.seconds(15);
const PEER_TAG_SYNC_RETRY_DELAYS = [
  Duration.seconds(3),
  Duration.seconds(10),
  Duration.seconds(30),
] as const;

const hasChanges = (payload: TagSyncPayload): boolean =>
  payload.tags.length > 0 || payload.repositoryTags.length > 0;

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

export class TagSync extends Context.Service<
  TagSync,
  {
    readonly syncWithPeer: (
      peerEnvironmentId: EnvironmentId,
      payload?: TagSyncPayload,
    ) => Effect.Effect<void>;
    readonly gossip: (
      changed: TagSyncPayload,
      excludeEnvironmentId?: EnvironmentId,
    ) => Effect.Effect<void>;
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/tags/TagSync") {}

const make = Effect.gen(function* () {
  const tagService = yield* TagService.TagService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const peerLinks = yield* PeerLinks.PeerLinks;
  const httpClient = yield* PeerLinks.peerHttpClient;

  const syncWithPeerOutcome = Effect.fn("TagSync.syncWithPeerOutcome")(function* (
    peerEnvironmentId: EnvironmentId,
    payload: TagSyncPayload | undefined,
    allowFollowUp: boolean,
  ): Effect.fn.Return<"synced" | "skipped" | "rejected" | "failed"> {
    if (peerLinks.disabled !== undefined) {
      return "skipped";
    }
    let peerSupportsRepositoryTags: boolean | undefined;
    return yield* Effect.gen(function* () {
      const [resolved, self] = yield* Effect.all([
        peerLinks.resolve(peerEnvironmentId),
        environment.getDescriptor,
      ]);
      // Fenced / read-only links cannot mutate a peer's tags; skip outbound write sync.
      if (resolved.link !== undefined && resolved.link.access !== "full-access") {
        return "skipped" as const;
      }
      peerSupportsRepositoryTags = resolved.capabilities?.repositoryTags;
      // Skip outbound POST when a resolved peer explicitly does not advertise repository tags.
      if (resolved.capabilities !== undefined && resolved.capabilities.repositoryTags !== true) {
        yield* Effect.logDebug("Peer does not advertise repositoryTags capability; skipping", {
          peerEnvironmentId,
        });
        return "skipped" as const;
      }
      const outbound = payload ?? (yield* tagService.snapshot);
      const authHeaders = {
        ...PeerLinks.peerAuthHeaders(resolved),
        [PEER_TAG_SYNC_SOURCE_HEADER]: self.environmentId,
      };
      const client = yield* HttpApiClient.make(PeerTagSyncApi, {
        baseUrl: resolved.url,
        transformClient: HttpClient.mapRequest((request) =>
          HttpClientRequest.setHeaders(request, authHeaders),
        ),
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));

      const response = yield* client.peerLink
        .tagsSync({
          headers: {},
          payload: outbound,
        })
        .pipe(Effect.timeout(PEER_TAG_SYNC_TIMEOUT));
      yield* peerLinks.recordOutcome(peerEnvironmentId, { error: null }).pipe(Effect.ignore);
      const localAfter = hasChanges(response.snapshot)
        ? (yield* tagService.applyRemoteSync(response.snapshot, peerEnvironmentId)).snapshot
        : yield* tagService.snapshot;
      if (allowFollowUp) {
        // Push back any local offline entries or freshly produced merge tombstones the peer still lacks.
        const peerMissing = mergeTagRegistries(response.snapshot, localAfter).changed;
        if (hasChanges(peerMissing)) {
          yield* client.peerLink
            .tagsSync({
              headers: {},
              payload: peerMissing,
            })
            .pipe(Effect.timeout(PEER_TAG_SYNC_TIMEOUT));
        }
      }
      return "synced" as const;
    }).pipe(
      Effect.catchCause((cause) => {
        if (isAuthorizationRejection(cause)) {
          return Effect.logDebug("Peer tag sync refused by authorization/policy", {
            peerEnvironmentId,
            cause,
          }).pipe(Effect.as("rejected" as const));
        }
        if (peerSupportsRepositoryTags !== true && isUnsupportedPeerRoute(cause)) {
          return Effect.logDebug("Peer does not support tag sync route yet; skipping", {
            peerEnvironmentId,
          }).pipe(Effect.as("skipped" as const));
        }
        return peerLinks
          .recordOutcome(peerEnvironmentId, { error: Cause.pretty(cause).slice(0, 240) })
          .pipe(
            Effect.ignore,
            Effect.andThen(Effect.logDebug("Peer tag sync failed", { peerEnvironmentId, cause })),
            Effect.as("failed" as const),
          );
      }),
    );
  });

  const syncWithPeer: TagSync["Service"]["syncWithPeer"] = (peerEnvironmentId, payload) =>
    syncWithPeerOutcome(peerEnvironmentId, payload, true).pipe(Effect.asVoid);

  const gossip: TagSync["Service"]["gossip"] = Effect.fn("TagSync.gossip")(
    function* (changed, excludeEnvironmentId) {
      if (!hasChanges(changed) || peerLinks.disabled !== undefined) return;
      const peers = yield* peerLinks.names.pipe(Effect.orElseSucceed(() => []));
      const targets = peers.filter((peer) => peer.environmentId !== excludeEnvironmentId);
      if (targets.length === 0) return;
      yield* Effect.forEach(targets, (peer) => syncWithPeer(peer.environmentId, changed), {
        concurrency: 4,
        discard: true,
      });
    },
  );

  const start: TagSync["Service"]["start"] = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const inFlightPeers = new Set<EnvironmentId>();
    const dirtyPeers = new Set<EnvironmentId>();
    const retryAttemptByPeer = new Map<EnvironmentId, number>();

    const schedulePeerSync = Effect.fn("TagSync.schedulePeerSync")(function* (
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
            const delay = PEER_TAG_SYNC_RETRY_DELAYS[attempt];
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
          Effect.logDebug("Peer tag sync worker stopped", { peerEnvironmentId, cause }),
        ),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    });

    const scheduleGossip = Effect.fn("TagSync.scheduleGossip")(function* (
      changed: TagSyncPayload,
      excludeEnvironmentId?: EnvironmentId,
    ) {
      if (!hasChanges(changed) || peerLinks.disabled !== undefined) return;
      const peers = yield* peerLinks.names.pipe(Effect.orElseSucceed(() => []));
      for (const peer of peers) {
        if (peer.environmentId === excludeEnvironmentId) continue;
        yield* schedulePeerSync(peer.environmentId, false);
      }
    });

    yield* tagService.syncChanges.pipe(
      Stream.runForEach((event) => scheduleGossip(event.changed, event.sourcePeerEnvironmentId)),
      Effect.catchCause((cause) => Effect.logDebug("Tag sync gossip stream stopped", { cause })),
      Effect.forkScoped,
    );
    if (peerLinks.linkEvents !== undefined) {
      yield* peerLinks.linkEvents.pipe(
        Stream.runForEach((peerEnvironmentId) => schedulePeerSync(peerEnvironmentId, true)),
        Effect.catchCause((cause) => Effect.logDebug("Tag sync link stream stopped", { cause })),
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
      Effect.catchCause((cause) => Effect.logDebug("Initial peer tag sync failed", { cause })),
      Effect.forkScoped,
    );
  });

  return TagSync.of({
    syncWithPeer,
    gossip,
    start,
  });
});

export const layer = Layer.effect(TagSync, make);
