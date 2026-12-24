import {
  EnvironmentHttpApi,
  mergeTagRegistries,
  type EnvironmentId,
  type TagSyncPayload,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { PEER_TAG_SYNC_SOURCE_HEADER } from "../peer/http.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as TagService from "./TagService.ts";

const PeerTagSyncApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

const hasChanges = (payload: TagSyncPayload): boolean =>
  payload.tags.length > 0 || payload.repositoryTags.length > 0;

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

  const syncWithPeerInternal = Effect.fn("TagSync.syncWithPeer")(function* (
    peerEnvironmentId: EnvironmentId,
    payload: TagSyncPayload | undefined,
    allowFollowUp: boolean,
  ) {
    yield* Effect.gen(function* () {
      const [resolved, self] = yield* Effect.all([
        peerLinks.resolve(peerEnvironmentId),
        environment.getDescriptor,
      ]);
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

      const response = yield* client.peerLink.tagsSync({
        headers: {},
        payload: outbound,
      });
      yield* peerLinks.recordOutcome(peerEnvironmentId, { error: null }).pipe(Effect.ignore);
      const localAfter = hasChanges(response.snapshot)
        ? (yield* tagService.applyRemoteSync(response.snapshot, peerEnvironmentId)).snapshot
        : yield* tagService.snapshot;
      if (allowFollowUp) {
        // Push back any local offline entries or freshly produced merge tombstones the peer still lacks.
        const peerMissing = mergeTagRegistries(response.snapshot, localAfter).changed;
        if (hasChanges(peerMissing)) {
          yield* client.peerLink.tagsSync({
            headers: {},
            payload: peerMissing,
          });
        }
      }
    }).pipe(
      Effect.catchCause((cause) =>
        peerLinks
          .recordOutcome(peerEnvironmentId, { error: Cause.pretty(cause).slice(0, 240) })
          .pipe(
            Effect.ignore,
            Effect.andThen(Effect.logDebug("Peer tag sync failed", { peerEnvironmentId, cause })),
          ),
      ),
    );
  });

  const syncWithPeer: TagSync["Service"]["syncWithPeer"] = (peerEnvironmentId, payload) =>
    syncWithPeerInternal(peerEnvironmentId, payload, true);

  const gossip: TagSync["Service"]["gossip"] = Effect.fn("TagSync.gossip")(
    function* (changed, excludeEnvironmentId) {
      if (!hasChanges(changed)) return;
      const peers = yield* peerLinks.names.pipe(Effect.orElseSucceed(() => []));
      const targets = peers.filter((peer) => peer.environmentId !== excludeEnvironmentId);
      if (targets.length === 0) return;
      yield* Effect.forEach(targets, (peer) => syncWithPeer(peer.environmentId, changed), {
        concurrency: "unbounded",
        discard: true,
      });
    },
  );

  const start: TagSync["Service"]["start"] = Effect.gen(function* () {
    yield* tagService.syncChanges.pipe(
      Stream.runForEach((event) => gossip(event.changed, event.sourcePeerEnvironmentId)),
      Effect.catchCause((cause) => Effect.logDebug("Tag sync gossip stream stopped", { cause })),
      Effect.forkScoped,
    );
    if (peerLinks.linkEvents !== undefined) {
      yield* peerLinks.linkEvents.pipe(
        Stream.runForEach((peerEnvironmentId) => syncWithPeer(peerEnvironmentId)),
        Effect.catchCause((cause) => Effect.logDebug("Tag sync link stream stopped", { cause })),
        Effect.forkScoped,
      );
    }
    yield* peerLinks.names.pipe(
      Effect.flatMap((peers) =>
        Effect.forEach(peers, (peer) => syncWithPeer(peer.environmentId), {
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
