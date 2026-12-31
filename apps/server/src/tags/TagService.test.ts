import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  IsoDateTime,
  mergeTagRegistries,
  normalizeTagName,
  PeerLinkError,
  ProjectIconColor,
  TagIconName,
  TagId,
  TagName,
  TrimmedNonEmptyString,
  WS_METHODS,
  type TagEntity,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";
import { isPeerRoute, peerRequestHeaders } from "../peer/noiseTrust.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Ws from "../ws.ts";
import * as TagService from "./TagService.ts";
import * as TagStore from "./TagStore.ts";
import * as TagSync from "./TagSync.ts";

const makeTestEnv = (envId: string) =>
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getDescriptor: Effect.succeed({
      environmentId: EnvironmentId.make(envId),
      label: envId,
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true },
    }),
  } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

const makeRandomLayer = () => {
  let next = 1;
  return Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((size) => {
      const out = new Uint8Array(size);
      out.fill(next & 0xff);
      next += 1;
      return out;
    }),
  );
};

const makeTagLayer = (envId: string) =>
  TagService.layer.pipe(
    Layer.provideMerge(TagStore.layer),
    Layer.provide(makeTestEnv(envId)),
    Layer.provide(makeRandomLayer()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

describe("TagStore & TagService", () => {
  it.effect("applies migration 201 and enforces unique active normalized_name", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const tags = yield* TagService.TagService;

      const tables = yield* sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('tags', 'repository_tags')
      `;
      assert.deepEqual(tables.map((t) => t.name).toSorted(), ["repository_tags", "tags"]);

      const created = yield* tags.create({
        id: TagId.make("tag-beidou"),
        name: TagName.make("北斗"),
        color: ProjectIconColor.make("blue"),
      });
      assert.equal(created.normalizedName, normalizeTagName("北斗"));

      const duplicate = yield* Effect.flip(
        tags.create({
          id: TagId.make("tag-beidou-2"),
          name: TagName.make("  北斗  "),
          color: ProjectIconColor.make("emerald"),
        }),
      );
      assert.equal(duplicate.reason, "conflict");

      // Idempotent fan-out retry with same id and timestamp returns the existing entity.
      const retried = yield* tags.create({
        id: created.id,
        name: created.name,
        color: created.color,
        updatedAt: created.updatedAt,
      });
      assert.equal(retried.id, created.id);
    }).pipe(Effect.provide(makeTagLayer("env-a"))),
  );

  it.effect("supports update, pin, reorder, repository bindings, and cascading soft delete", () =>
    Effect.gen(function* () {
      const tags = yield* TagService.TagService;
      const repoA = TrimmedNonEmptyString.make("github.com/org/repo-a");
      const repoB = TrimmedNonEmptyString.make("github.com/org/repo-b");

      const first = yield* tags.create({
        name: TagName.make("T3code"),
        color: ProjectIconColor.make("blue"),
      });
      const second = yield* tags.create({
        name: TagName.make("银行专线"),
        color: ProjectIconColor.make("amber"),
      });

      const pinnedAt = IsoDateTime.make("2026-12-24T01:00:00.000Z");
      const updated = yield* tags.update({
        id: second.id,
        pinnedAt,
      });
      assert.equal(updated.pinnedAt, pinnedAt);

      yield* tags.reorder({ orderedTagIds: [second.id, first.id] });
      const activeAfterReorder = yield* tags.listActiveTags;
      assert.deepEqual(
        activeAfterReorder.map((t) => t.id),
        [second.id, first.id],
      );

      yield* tags.setRepositoryTags({ repositoryKey: repoA, tagIds: [first.id, second.id] });
      yield* tags.setRepositoryTags({ repositoryKey: repoB, tagIds: [first.id] });

      const listed = yield* tags.listActive({ pinnedOnly: true });
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.tag.id, second.id);
      assert.deepEqual(listed[0]?.repositoryKeys, [repoA]);

      const deleted = yield* tags.delete({ id: first.id });
      assert.isNotNull(deleted.deletedAt);
      assert.isNull(deleted.mergedIntoTagId);

      const snapshot = yield* tags.snapshot;
      const activeBindingsForDeleted = snapshot.repositoryTags.filter(
        (b) => b.tagId === first.id && b.deletedAt === null,
      );
      assert.equal(activeBindingsForDeleted.length, 0);

      // Deleted tag cannot be newly bound to a repository.
      const rejected = yield* Effect.flip(
        tags.setRepositoryTags({ repositoryKey: repoB, tagIds: [first.id] }),
      );
      assert.equal(rejected.reason, "not_found");
    }).pipe(Effect.provide(makeTagLayer("env-a"))),
  );

  it.effect(
    "merges duplicate active tags across three offline nodes in SQLite without UNIQUE errors or gossip loops",
    () =>
      Effect.gen(function* () {
        const repoKey = TrimmedNonEmptyString.make("github.com/uiliugang/beidou");
        const makeNode = () => makeTagLayer("env-node");
        const envA = EnvironmentId.make("env-a");
        const envB = EnvironmentId.make("env-b");

        const tagA: TagEntity = {
          id: TagId.make("tag-a"),
          name: TagName.make("北斗"),
          normalizedName: normalizeTagName("北斗"),
          color: "blue",
          sortOrder: 0,
          pinnedAt: null,
          createdAt: IsoDateTime.make("2026-12-24T00:01:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-24T00:01:00.000Z"),
          updatedByEnvironmentId: envA,
          deletedAt: null,
          mergedIntoTagId: null,
        };
        const tagB: TagEntity = {
          id: TagId.make("tag-b"),
          name: TagName.make("北斗"),
          normalizedName: normalizeTagName("北斗"),
          color: "emerald",
          sortOrder: 0,
          pinnedAt: null,
          createdAt: IsoDateTime.make("2026-12-24T00:02:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-24T00:02:00.000Z"),
          updatedByEnvironmentId: envB,
          deletedAt: null,
          mergedIntoTagId: null,
        };
        const bindingB = {
          repositoryKey: repoKey,
          tagId: tagB.id,
          updatedAt: IsoDateTime.make("2026-12-24T00:02:30.000Z"),
          updatedByEnvironmentId: envB,
          deletedAt: null,
        };

        // Node A has tagA; syncs with node B (tagB + bindingB).
        const resultA = yield* Effect.gen(function* () {
          const service = yield* TagService.TagService;
          yield* service.applyRemoteSync({ tags: [tagA], repositoryTags: [] }, envA);
          const merged = yield* service.applyRemoteSync(
            { tags: [tagB], repositoryTags: [bindingB] },
            envB,
          );
          // Re-applying identical state yields empty delta (gossip loop termination).
          const repeat = yield* service.applyRemoteSync(merged.snapshot, envB);
          assert.equal(repeat.changed.tags.length, 0);
          assert.equal(repeat.changed.repositoryTags.length, 0);
          return merged;
        }).pipe(Effect.provide(makeNode()));

        // Node C originally received only tagB, then syncs with A's merged state.
        const resolvedOnC = yield* Effect.gen(function* () {
          const service = yield* TagService.TagService;
          yield* service.applyRemoteSync({ tags: [tagB], repositoryTags: [bindingB] }, envB);
          yield* service.applyRemoteSync(resultA.snapshot, envA);
          return yield* service.resolveCanonicalTagIds([tagB.id]);
        }).pipe(Effect.provide(makeNode()));

        assert.deepEqual(resolvedOnC, [tagA.id]);
      }),
  );

  it.effect(
    "ignores stale LWW writes, preserves mergedIntoTagId on delete, and streams changes without gaps",
    () =>
      Effect.gen(function* () {
        const tags = yield* TagService.TagService;
        const repoKey = TrimmedNonEmptyString.make("github.com/org/lww-repo");

        const created = yield* tags.create({
          id: TagId.make("tag-lww"),
          name: TagName.make("LWW"),
          color: ProjectIconColor.make("blue"),
          updatedAt: IsoDateTime.make("2026-12-24T05:00:00.000Z"),
        });

        // Stale update must not regress newer color/name.
        const staleUpdate = yield* tags.update({
          id: created.id,
          name: TagName.make("StaleName"),
          color: ProjectIconColor.make("rose"),
          updatedAt: IsoDateTime.make("2026-12-24T04:00:00.000Z"),
        });
        assert.equal(staleUpdate.name, "LWW");
        assert.equal(staleUpdate.color, "blue");

        // Newer binding followed by stale unbind must keep binding active.
        yield* tags.setRepositoryTags({
          repositoryKey: repoKey,
          tagIds: [created.id],
          updatedAt: IsoDateTime.make("2026-12-24T06:00:00.000Z"),
        });
        yield* tags.setRepositoryTags({
          repositoryKey: repoKey,
          tagIds: [],
          updatedAt: IsoDateTime.make("2026-12-24T05:30:00.000Z"),
        });
        const afterStaleUnbind = yield* tags.snapshot;
        assert.equal(
          afterStaleUnbind.repositoryTags.filter(
            (b) => b.repositoryKey === repoKey && b.deletedAt === null,
          ).length,
          1,
        );

        // Subscribe to changes stream and mutate; stream must emit initial + updated snapshot.
        const collectedFiber = yield* tags.changes.pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* tags.update({
          id: created.id,
          name: TagName.make("LWW-Updated"),
          updatedAt: IsoDateTime.make("2026-12-24T07:00:00.000Z"),
        });
        const emitted = yield* Fiber.join(collectedFiber);
        assert.equal(emitted.length, 2);
        assert.equal(emitted[1]?.tags.find((t) => t.id === created.id)?.name, "LWW-Updated");

        // Deleting a merge tombstone must preserve its mergedIntoTagId.
        const loser: TagEntity = {
          id: TagId.make("tag-lww-loser"),
          name: TagName.make("LWW-Updated"),
          normalizedName: normalizeTagName("LWW-Updated"),
          color: "amber",
          sortOrder: 0,
          pinnedAt: null,
          createdAt: IsoDateTime.make("2026-12-24T08:00:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-24T08:00:00.000Z"),
          updatedByEnvironmentId: EnvironmentId.make("env-b"),
          deletedAt: null,
          mergedIntoTagId: null,
        };
        yield* tags.applyRemoteSync(
          { tags: [loser], repositoryTags: [] },
          EnvironmentId.make("env-b"),
        );
        const afterDeleteMerged = yield* tags.delete({
          id: loser.id,
          updatedAt: IsoDateTime.make("2026-12-24T09:00:00.000Z"),
        });
        // Online delete after merge user-deletes BOTH winner and merged alias so old names never resurrect.
        assert.equal(afterDeleteMerged.id, created.id);
        assert.isNotNull(afterDeleteMerged.deletedAt);
        const snapAfterDelete = yield* tags.snapshot;
        const loserAfterDelete = snapAfterDelete.tags.find((t) => t.id === loser.id);
        assert.isNotNull(loserAfterDelete?.deletedAt);
        assert.isNull(loserAfterDelete?.mergedIntoTagId);

        // Neither `create` nor `upsert` can resurrect or overwrite a deleted tag ID.
        const recreateErr = yield* Effect.flip(
          tags.create({
            id: created.id,
            name: TagName.make("Resurrected"),
            color: ProjectIconColor.make("blue"),
            updatedAt: IsoDateTime.make("2026-12-24T10:00:00.000Z"),
          }),
        );
        assert.equal(recreateErr.reason, "conflict");
        const upsertErr = yield* Effect.flip(
          tags.upsert({
            id: created.id,
            name: TagName.make("Resurrected"),
            updatedAt: IsoDateTime.make("2026-12-24T10:00:00.000Z"),
          }),
        );
        assert.equal(upsertErr.reason, "not_found");
      }).pipe(Effect.provide(makeTagLayer("env-a"))),
  );

  it.effect(
    "handles SQLite active tag 2-way name swaps and 3-way name rotations atomically without UNIQUE conflicts",
    () =>
      Effect.gen(function* () {
        const tags = yield* TagService.TagService;
        const envB = EnvironmentId.make("env-swap-b");
        const a = yield* tags.create({
          id: TagId.make("swap-a"),
          name: TagName.make("Alpha"),
          color: ProjectIconColor.make("blue"),
          updatedAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
        });
        const b = yield* tags.create({
          id: TagId.make("swap-b"),
          name: TagName.make("Beta"),
          color: ProjectIconColor.make("emerald"),
          updatedAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
        });
        const c = yield* tags.create({
          id: TagId.make("swap-c"),
          name: TagName.make("Gamma"),
          color: ProjectIconColor.make("amber"),
          updatedAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
        });

        // 2-way swap: a=Beta, b=Alpha.
        yield* tags.applyRemoteSync(
          {
            tags: [
              {
                ...a,
                name: TagName.make("Beta"),
                normalizedName: normalizeTagName("Beta"),
                updatedAt: IsoDateTime.make("2026-12-24T02:00:00.000Z"),
                updatedByEnvironmentId: envB,
              },
              {
                ...b,
                name: TagName.make("Alpha"),
                normalizedName: normalizeTagName("Alpha"),
                updatedAt: IsoDateTime.make("2026-12-24T02:00:00.000Z"),
                updatedByEnvironmentId: envB,
              },
            ],
            repositoryTags: [],
          },
          envB,
        );
        const afterSwap = yield* tags.listActiveTags;
        assert.equal(afterSwap.find((t) => t.id === a.id)?.name, "Beta");
        assert.equal(afterSwap.find((t) => t.id === b.id)?.name, "Alpha");

        // 3-way rotation: a->Gamma, b->Beta, c->Alpha.
        yield* tags.applyRemoteSync(
          {
            tags: [
              {
                ...a,
                name: TagName.make("Gamma"),
                normalizedName: normalizeTagName("Gamma"),
                updatedAt: IsoDateTime.make("2026-12-24T03:00:00.000Z"),
                updatedByEnvironmentId: envB,
              },
              {
                ...b,
                name: TagName.make("Beta"),
                normalizedName: normalizeTagName("Beta"),
                updatedAt: IsoDateTime.make("2026-12-24T03:00:00.000Z"),
                updatedByEnvironmentId: envB,
              },
              {
                ...c,
                name: TagName.make("Alpha"),
                normalizedName: normalizeTagName("Alpha"),
                updatedAt: IsoDateTime.make("2026-12-24T03:00:00.000Z"),
                updatedByEnvironmentId: envB,
              },
            ],
            repositoryTags: [],
          },
          envB,
        );
        const afterRotation = yield* tags.listActiveTags;
        assert.equal(afterRotation.find((t) => t.id === a.id)?.name, "Gamma");
        assert.equal(afterRotation.find((t) => t.id === b.id)?.name, "Beta");
        assert.equal(afterRotation.find((t) => t.id === c.id)?.name, "Alpha");
      }).pipe(Effect.provide(makeTagLayer("env-swap-a"))),
  );

  it.effect(
    "allows /peer/tags/sync through peer route trust and converges 2-node duplicate merges + 3-node gossip without loops",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          assert.isTrue(isPeerRoute("POST", "/peer/tags/sync"));
          assert.isTrue(isPeerRoute("POST", "/api/ssh-bridge/bridge1234/peer/tags/sync"));
          assert.isTrue(peerRequestHeaders.includes("x-t3-source-environment-id"));

          const envA = EnvironmentId.make("env-sync-a");
          const envB = EnvironmentId.make("env-sync-b");
          const envC = EnvironmentId.make("env-sync-c");

          const nodeA = yield* Layer.build(makeTagLayer(envA));
          const nodeB = yield* Layer.build(makeTagLayer(envB));
          const nodeC = yield* Layer.build(makeTagLayer(envC));

          const serviceByEnv = new Map<EnvironmentId, TagService.TagService["Service"]>([
            [envA, yield* TagService.TagService.pipe(Effect.provideContext(nodeA))],
            [envB, yield* TagService.TagService.pipe(Effect.provideContext(nodeB))],
            [envC, yield* TagService.TagService.pipe(Effect.provideContext(nodeC))],
          ]);
          const hostToEnv = new Map<string, EnvironmentId>([
            ["https://env-a.peer", envA],
            ["https://env-b.peer", envB],
            ["https://env-c.peer", envC],
          ]);

          let httpPosts = 0;
          const syncErrors: Array<string> = [];
          const peerHttp = HttpClient.make((request, url) =>
            Effect.gen(function* () {
              httpPosts += 1;
              if (
                url.origin === "https://env-legacy.peer" ||
                url.origin === "https://env-upgraded-404.peer"
              ) {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify({ error: "Not found" }), {
                    status: 404,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }
              const targetEnv = hostToEnv.get(url.origin);
              const targetService = targetEnv ? serviceByEnv.get(targetEnv) : undefined;
              assert.isDefined(targetService);
              const rawBody =
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : "{}";
              const payload = JSON.parse(rawBody) as {
                tags: ReadonlyArray<TagEntity>;
                repositoryTags: ReadonlyArray<never>;
              };
              const sourceHeader = request.headers["x-t3-source-environment-id"];
              const applied = yield* targetService
                .applyRemoteSync(
                  payload,
                  sourceHeader ? EnvironmentId.make(sourceHeader) : undefined,
                )
                .pipe(Effect.orDie);
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(applied), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }),
          );

          const makePeerSyncFor = (
            selfEnv: EnvironmentId,
            peers: ReadonlyArray<{
              readonly env: EnvironmentId;
              readonly url: string;
              readonly capabilities?: {
                readonly repositoryTags?: boolean;
                readonly multiRepositoryWorkspaces?: boolean;
              };
            }>,
          ) => {
            const peerMap = new Map(peers.map((p) => [p.env, p]));
            const peerLinksLayer = Layer.succeed(PeerLinks.PeerLinks, {
              resolve: (id: EnvironmentId) => {
                const entry = peerMap.get(id)!;
                return Effect.succeed({
                  link: {
                    environmentId: id,
                    access: id === EnvironmentId.make("env-readonly") ? "read-only" : "full-access",
                  },
                  environmentId: id,
                  url: entry.url,
                  token: "tok",
                  name: id,
                  ...(entry.capabilities === undefined ? {} : { capabilities: entry.capabilities }),
                } as never);
              },
              names: Effect.succeed(
                peers.map((p) => ({ environmentId: p.env, name: p.env })) as never,
              ),
              recordOutcome: (_id: EnvironmentId, outcome: { readonly error: string | null }) =>
                Effect.sync(() => {
                  if (outcome.error !== null) syncErrors.push(outcome.error);
                }),
            } as unknown as PeerLinks.PeerLinks["Service"]);

            const tagSvcLayer = Layer.succeed(TagService.TagService, serviceByEnv.get(selfEnv)!);
            return TagSync.layer.pipe(
              Layer.provide(tagSvcLayer),
              Layer.provide(makeTestEnv(selfEnv)),
              Layer.provide(peerLinksLayer),
              Layer.provide(Layer.succeed(HttpClient.HttpClient, peerHttp)),
            );
          };

          const syncA = yield* TagSync.TagSync.pipe(
            Effect.provide(makePeerSyncFor(envA, [{ env: envB, url: "https://env-b.peer" }])),
          );
          const syncB = yield* TagSync.TagSync.pipe(
            Effect.provide(
              makePeerSyncFor(envB, [
                { env: envA, url: "https://env-a.peer" },
                { env: envC, url: "https://env-c.peer" },
              ]),
            ),
          );

          // Offline duplicate active tags created on A and B.
          const tagA = yield* serviceByEnv.get(envA)!.create({
            id: TagId.make("tag-sync-win"),
            name: TagName.make("北斗"),
            color: ProjectIconColor.make("blue"),
            updatedAt: IsoDateTime.make("2026-12-24T00:01:00.000Z"),
          });
          const tagB = yield* serviceByEnv.get(envB)!.create({
            id: TagId.make("tag-sync-lose"),
            name: TagName.make("北斗"),
            color: ProjectIconColor.make("emerald"),
            updatedAt: IsoDateTime.make("2026-12-24T00:02:00.000Z"),
          });

          // Single syncWithPeer from A -> B must converge BOTH A and B (follow-up push!).
          yield* syncA.syncWithPeer(envB);
          assert.deepEqual(syncErrors, []);

          const snapA = yield* serviceByEnv.get(envA)!.snapshot;
          const snapB = yield* serviceByEnv.get(envB)!.snapshot;
          assert.equal(snapA.tags.find((t) => t.id === tagB.id)?.mergedIntoTagId, tagA.id);
          assert.equal(snapB.tags.find((t) => t.id === tagB.id)?.mergedIntoTagId, tagA.id);

          // Now relay from B -> C and re-sync B -> A; gossip delta must converge cleanly without loops.
          const postsBeforeRelay = httpPosts;
          yield* syncB.syncWithPeer(envC);
          const snapC = yield* serviceByEnv.get(envC)!.snapshot;
          assert.equal(snapC.tags.find((t) => t.id === tagB.id)?.mergedIntoTagId, tagA.id);

          // Repeat A -> B sync: already converged, so no follow-up POST is needed (only 1 POST).
          const postsBeforeRepeat = httpPosts;
          yield* syncA.syncWithPeer(envB);
          assert.equal(httpPosts - postsBeforeRepeat, 1);
          assert.isAbove(postsBeforeRepeat, postsBeforeRelay);

          // Sender-side M1 check: read-only peer link is skipped without sending any HTTP POST.
          const readOnlyEnv = EnvironmentId.make("env-readonly");
          const syncReadOnly = yield* TagSync.TagSync.pipe(
            Effect.provide(
              makePeerSyncFor(envA, [{ env: readOnlyEnv, url: "https://env-ro.peer" }]),
            ),
          );
          const postsBeforeReadOnly = httpPosts;
          yield* syncReadOnly.syncWithPeer(readOnlyEnv);
          assert.equal(httpPosts, postsBeforeReadOnly);
          assert.deepEqual(syncErrors, []);

          // Rolling upgrade check 1: a peer advertising capabilities without repositoryTags
          // is skipped immediately without sending any HTTP POST or recording an error.
          const legacyCapEnv = EnvironmentId.make("env-legacy-cap");
          const syncLegacyCap = yield* TagSync.TagSync.pipe(
            Effect.provide(
              makePeerSyncFor(envA, [
                {
                  env: legacyCapEnv,
                  url: "https://env-legacy.peer",
                  capabilities: { multiRepositoryWorkspaces: true },
                },
              ]),
            ),
          );
          const postsBeforeLegacyCap = httpPosts;
          yield* syncLegacyCap.syncWithPeer(legacyCapEnv);
          assert.equal(httpPosts, postsBeforeLegacyCap);
          assert.deepEqual(syncErrors, []);

          // Rolling upgrade check 2: a peer with unknown capabilities returning HTTP 404 is
          // skipped cleanly without polluting peer link error state.
          const legacyEnv = EnvironmentId.make("env-legacy-404");
          const syncLegacy = yield* TagSync.TagSync.pipe(
            Effect.provide(
              makePeerSyncFor(envA, [{ env: legacyEnv, url: "https://env-legacy.peer" }]),
            ),
          );
          const postsBeforeLegacy = httpPosts;
          yield* syncLegacy.syncWithPeer(legacyEnv);
          assert.equal(httpPosts - postsBeforeLegacy, 1);
          assert.deepEqual(syncErrors, []);

          // Upgraded peer failure check: a peer advertising capabilities.repositoryTags = true
          // that returns HTTP 404 must be recorded as a real sync failure (never silently skipped).
          const upgraded404Env = EnvironmentId.make("env-upgraded-404");
          const syncUpgraded404 = yield* TagSync.TagSync.pipe(
            Effect.provide(
              makePeerSyncFor(envA, [
                {
                  env: upgraded404Env,
                  url: "https://env-upgraded-404.peer",
                  capabilities: { repositoryTags: true },
                },
              ]),
            ),
          );
          const postsBeforeUpgraded404 = httpPosts;
          yield* syncUpgraded404.syncWithPeer(upgraded404Env);
          assert.equal(httpPosts - postsBeforeUpgraded404, 1);
          assert.equal(syncErrors.length, 1);
        }),
      ),
  );

  it.effect(
    "preserves peer retry backoff when local tag gossip arrives while an offline peer sync is in flight",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const envA = EnvironmentId.make("env-a");
          const envOffline = EnvironmentId.make("env-offline");
          const tagService = yield* TagService.TagService;
          const attempts = yield* Queue.unbounded<number>();
          let resolveCalls = 0;

          const peerLinksLayer = Layer.succeed(PeerLinks.PeerLinks, {
            resolve: () =>
              Effect.suspend(() => {
                resolveCalls += 1;
                return Queue.offer(attempts, resolveCalls).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new PeerLinkError({
                        reason: "unreachable",
                        message: "peer offline",
                      }),
                    ),
                  ),
                );
              }),
            names: Effect.succeed([{ environmentId: envOffline, name: "offline-peer" }] as never),
            recordOutcome: () => Effect.void,
          } as unknown as PeerLinks.PeerLinks["Service"]);

          const dummyHttp = HttpClient.make(() => Effect.die("unexpected http request"));
          const sync = yield* TagSync.TagSync.pipe(
            Effect.provide(
              TagSync.layer.pipe(
                Layer.provide(Layer.succeed(TagService.TagService, tagService)),
                Layer.provide(makeTestEnv(envA)),
                Layer.provide(peerLinksLayer),
                Layer.provide(Layer.succeed(HttpClient.HttpClient, dummyHttp)),
              ),
            ),
          );

          yield* sync.start;

          // Initial startup attempt fails and schedules the 3s retry.
          assert.equal(yield* Queue.take(attempts), 1);

          // Local tag gossip during backoff must not reset retry attempts back to 3s.
          yield* tagService.create({
            id: TagId.make("tag-gossip-1"),
            name: TagName.make("Gossip 1"),
            color: ProjectIconColor.make("blue"),
            updatedAt: IsoDateTime.make("2026-12-25T00:01:00.000Z"),
          });
          yield* TestClock.adjust("3 seconds");
          assert.equal(yield* Queue.take(attempts), 2);

          yield* tagService.create({
            id: TagId.make("tag-gossip-2"),
            name: TagName.make("Gossip 2"),
            color: ProjectIconColor.make("emerald"),
            updatedAt: IsoDateTime.make("2026-12-25T00:02:00.000Z"),
          });
          yield* TestClock.adjust("3 seconds");
          assert.equal(resolveCalls, 2);
          yield* TestClock.adjust("7 seconds");
          assert.equal(yield* Queue.take(attempts), 3);

          yield* tagService.create({
            id: TagId.make("tag-gossip-3"),
            name: TagName.make("Gossip 3"),
            color: ProjectIconColor.make("amber"),
            updatedAt: IsoDateTime.make("2026-12-25T00:03:00.000Z"),
          });
          yield* TestClock.adjust("10 seconds");
          assert.equal(resolveCalls, 3);
          yield* TestClock.adjust("20 seconds");
          assert.equal(yield* Queue.take(attempts), 4);

          // Backoff budget [3s, 10s, 30s] is exhausted; no further attempts fire.
          yield* TestClock.adjust("60 seconds");
          assert.equal(resolveCalls, 4);
        }).pipe(Effect.provide(makeTagLayer("env-a"))),
      ),
  );

  it.effect(
    "supports Client Bridge incremental tags.syncApply reconciliation, idempotency, missing delta computation, and self sourceEnvironmentId hygiene",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const envA = EnvironmentId.make("env-bridge-a");
          const envB = EnvironmentId.make("env-bridge-b");
          const tagLayer = makeTagLayer(envA);
          const rpcLayer = Ws.layerTagsWsRpc.pipe(
            Layer.provideMerge(tagLayer),
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationOperateScope])),
            Layer.merge(
              RpcInstrumentation.makeRpcInstrumentationLayer({
                userAgent: undefined,
                surface: undefined,
              }),
            ),
          );

          yield* Effect.gen(function* () {
            const tags = yield* TagService.TagService;
            const client = yield* RpcTest.makeClient(Ws.TagsWsRpcGroup);

            // Env A already owns a local tag that Env B does not have yet.
            const localOnlyOnA = yield* tags.create({
              id: TagId.make("tag-local-a"),
              name: TagName.make("LocalA"),
              color: ProjectIconColor.make("blue"),
              updatedAt: IsoDateTime.make("2026-12-25T01:00:00.000Z"),
            });

            const fromB: TagEntity = {
              id: TagId.make("tag-remote-b"),
              name: TagName.make("RemoteB"),
              normalizedName: normalizeTagName("RemoteB"),
              color: "emerald",
              sortOrder: 1,
              pinnedAt: null,
              createdAt: IsoDateTime.make("2026-12-25T02:00:00.000Z"),
              updatedAt: IsoDateTime.make("2026-12-25T02:00:00.000Z"),
              updatedByEnvironmentId: envB,
              deletedAt: null,
              mergedIntoTagId: null,
            };
            const bindingFromB = {
              repositoryKey: TrimmedNonEmptyString.make("github.com/org/bridge-repo"),
              tagId: fromB.id,
              updatedAt: IsoDateTime.make("2026-12-25T02:05:00.000Z"),
              updatedByEnvironmentId: envB,
              deletedAt: null,
            };

            const remotePayload = { tags: [fromB], repositoryTags: [bindingFromB] };
            const first = yield* client[WS_METHODS.tagsSyncApply]({
              payload: remotePayload,
              sourceEnvironmentId: envB,
            });
            assert.deepEqual(
              first.changed.tags.map((t) => t.id),
              [fromB.id],
            );
            assert.equal(first.changed.repositoryTags.length, 1);
            assert.deepEqual(
              first.snapshot.tags.map((t) => t.id).toSorted(),
              [localOnlyOnA.id, fromB.id].toSorted(),
            );

            // Client Bridge computes what B is missing from A's returned snapshot.
            const missingOnB = mergeTagRegistries(remotePayload, first.snapshot).changed;
            assert.deepEqual(
              missingOnB.tags.map((t) => t.id),
              [localOnlyOnA.id],
            );

            // Re-applying the exact same payload is idempotent (empty changed delta).
            const second = yield* client[WS_METHODS.tagsSyncApply]({
              payload: remotePayload,
              sourceEnvironmentId: envB,
            });
            assert.equal(second.changed.tags.length, 0);
            assert.equal(second.changed.repositoryTags.length, 0);
            assert.equal(second.snapshot.tags.length, 2);

            // Passing self environmentId as sourceEnvironmentId strips the self source marker so
            // gossip delta events do not erroneously exclude self or break downstream fan-out.
            const deltaFiber = yield* tags.syncChanges.pipe(
              Stream.take(1),
              Stream.runCollect,
              Effect.forkChild,
            );
            yield* Effect.yieldNow;
            const selfSourceTag: TagEntity = {
              id: TagId.make("tag-self-source"),
              name: TagName.make("SelfSource"),
              normalizedName: normalizeTagName("SelfSource"),
              color: "amber",
              sortOrder: 2,
              pinnedAt: null,
              createdAt: IsoDateTime.make("2026-12-25T03:00:00.000Z"),
              updatedAt: IsoDateTime.make("2026-12-25T03:00:00.000Z"),
              updatedByEnvironmentId: envB,
              deletedAt: null,
              mergedIntoTagId: null,
            };
            yield* client[WS_METHODS.tagsSyncApply]({
              payload: { tags: [selfSourceTag], repositoryTags: [] },
              sourceEnvironmentId: envA,
            });
            const deltas = Array.from(yield* Fiber.join(deltaFiber));
            assert.equal(deltas.length, 1);
            assert.equal(deltas[0]?.sourcePeerEnvironmentId, undefined);
            assert.deepEqual(
              deltas[0]?.changed.tags.map((t) => t.id),
              [selfSourceTag.id],
            );
          }).pipe(Effect.provide(rpcLayer));
        }),
      ),
  );

  it.effect("persists, updates, preserves, syncs, and clears draftScopeDefault on tags", () =>
    Effect.gen(function* () {
      const tags = yield* TagService.TagService;
      const created = yield* tags.create({
        id: TagId.make("tag-default-scope"),
        name: TagName.make("DCIM"),
        color: ProjectIconColor.make("blue"),
        draftScopeDefault: {
          mode: "repositories",
          repositoryKeys: [
            TrimmedNonEmptyString.make("repo:fe"),
            TrimmedNonEmptyString.make("repo:api"),
            TrimmedNonEmptyString.make("repo:fe"),
          ],
        },
      });
      assert.deepEqual(created.draftScopeDefault, {
        mode: "repositories",
        repositoryKeys: [
          TrimmedNonEmptyString.make("repo:api"),
          TrimmedNonEmptyString.make("repo:fe"),
        ],
      });

      // Renaming without specifying draftScopeDefault preserves the configured default.
      const renamed = yield* tags.update({
        id: created.id,
        name: TagName.make("DCIM Core"),
      });
      assert.deepEqual(renamed.draftScopeDefault, created.draftScopeDefault);

      // Updating to scratch and back to auto (normalized to null) persists cleanly.
      const scratch = yield* tags.update({
        id: created.id,
        draftScopeDefault: { mode: "scratch" },
      });
      assert.deepEqual(scratch.draftScopeDefault, { mode: "scratch" });

      const resetAuto = yield* tags.update({
        id: created.id,
        draftScopeDefault: { mode: "auto" },
      });
      assert.equal(resetAuto.draftScopeDefault, null);

      // Auto mode with preferred server + preferred sub-repositories persists and round-trips.
      const preferredAuto = yield* tags.update({
        id: created.id,
        draftScopeDefault: {
          mode: "auto",
          preferredEnvironmentId: EnvironmentId.make("env-gm5"),
          repositoryKeys: [
            TrimmedNonEmptyString.make("repo:fe"),
            TrimmedNonEmptyString.make("repo:api"),
          ],
        },
      });
      assert.deepEqual(preferredAuto.draftScopeDefault, {
        mode: "auto",
        preferredEnvironmentId: EnvironmentId.make("env-gm5"),
        repositoryKeys: [
          TrimmedNonEmptyString.make("repo:api"),
          TrimmedNonEmptyString.make("repo:fe"),
        ],
      });

      const lastSelection = { environmentId: EnvironmentId.make("env-gm3"), repositoryKeys: [] };
      const remember = {
        mode: "repositories",
        repositoryKeys: [],
        rememberLastSelection: true,
      } as const;
      yield* tags.update({ id: created.id, draftScopeDefault: { ...remember, lastSelection } });
      const readDefault = tags.snapshot.pipe(
        Effect.map(
          (snapshot) => snapshot.tags.find((tag) => tag.id === created.id)?.draftScopeDefault,
        ),
      );
      assert.deepEqual(yield* readDefault, { ...remember, lastSelection });
      yield* tags.update({
        id: created.id,
        draftScopeDefault: { mode: "auto", rememberLastSelection: false, lastSelection },
      });
      assert.deepEqual(yield* readDefault, { mode: "auto", lastSelection });
      yield* tags.update({ id: created.id, draftScopeDefault: remember });
      assert.deepEqual(yield* readDefault, remember);

      const tooManyRemembered = yield* Effect.flip(
        tags.update({
          id: created.id,
          draftScopeDefault: {
            ...remember,
            lastSelection: {
              ...lastSelection,
              repositoryKeys: Array.from({ length: 17 }, (_, i) =>
                TrimmedNonEmptyString.make(`repo:${i}`),
              ),
            },
          },
        }),
      );
      assert.equal(tooManyRemembered.reason, "invalid");

      // Rejects more than 16 default repositories (both repositories and auto/ask modes).
      const tooMany = yield* Effect.flip(
        tags.update({
          id: created.id,
          draftScopeDefault: {
            mode: "repositories",
            repositoryKeys: Array.from({ length: 17 }, (_, i) =>
              TrimmedNonEmptyString.make(`repo:${i}`),
            ),
          },
        }),
      );
      assert.equal(tooMany.reason, "invalid");
      const tooManyAuto = yield* Effect.flip(
        tags.update({
          id: created.id,
          draftScopeDefault: {
            mode: "auto",
            repositoryKeys: Array.from({ length: 17 }, (_, i) =>
              TrimmedNonEmptyString.make(`repo:${i}`),
            ),
          },
        }),
      );
      assert.equal(tooManyAuto.reason, "invalid");

      // Upsert preserves an existing tag's draftScopeDefault when renaming/updating.
      const withDefault = yield* tags.update({
        id: created.id,
        draftScopeDefault: { mode: "scratch" },
      });
      const upserted = yield* tags.upsert({
        id: withDefault.id,
        name: TagName.make("DCIM Upserted"),
      });
      assert.deepEqual(upserted.draftScopeDefault, { mode: "scratch" });

      // Remote sync round-trips and normalizes draftScopeDefault, accepts legacy peers omitting
      // the field, and rejects payloads exceeding 16 repositories.
      const remoteSynced = yield* tags.applyRemoteSync({
        tags: [
          {
            id: TagId.make("tag-remote-default"),
            name: TagName.make("RemoteCombo"),
            normalizedName: "remotecombo",
            color: ProjectIconColor.make("emerald"),
            sortOrder: 3,
            pinnedAt: null,
            draftScopeDefault: {
              mode: "repositories",
              repositoryKeys: [
                TrimmedNonEmptyString.make("repo:z"),
                TrimmedNonEmptyString.make("repo:a"),
                TrimmedNonEmptyString.make("repo:z"),
              ],
            },
            createdAt: IsoDateTime.make("2026-12-24T00:00:00.000Z"),
            updatedAt: IsoDateTime.make("2026-12-24T00:05:00.000Z"),
            updatedByEnvironmentId: EnvironmentId.make("env-peer-new"),
            deletedAt: null,
            mergedIntoTagId: null,
          },
          {
            id: TagId.make("tag-remote-legacy"),
            name: TagName.make("LegacyPeer"),
            normalizedName: "legacypeer",
            color: ProjectIconColor.make("amber"),
            sortOrder: 4,
            pinnedAt: null,
            createdAt: IsoDateTime.make("2026-12-24T00:00:00.000Z"),
            updatedAt: IsoDateTime.make("2026-12-24T00:05:00.000Z"),
            updatedByEnvironmentId: EnvironmentId.make("env-peer-old"),
            deletedAt: null,
            mergedIntoTagId: null,
          },
        ],
        repositoryTags: [],
      });
      const syncedRemote = remoteSynced.snapshot.tags.find((t) => t.id === "tag-remote-default");
      const syncedLegacy = remoteSynced.snapshot.tags.find((t) => t.id === "tag-remote-legacy");
      assert.deepEqual(syncedRemote?.draftScopeDefault, {
        mode: "repositories",
        repositoryKeys: [
          TrimmedNonEmptyString.make("repo:a"),
          TrimmedNonEmptyString.make("repo:z"),
        ],
      });
      assert.equal(syncedLegacy?.draftScopeDefault ?? null, null);

      const invalidRemote = yield* Effect.flip(
        tags.applyRemoteSync({
          tags: [
            {
              id: TagId.make("tag-remote-overflow"),
              name: TagName.make("Overflow"),
              normalizedName: "overflow",
              color: ProjectIconColor.make("red"),
              sortOrder: 5,
              pinnedAt: null,
              draftScopeDefault: {
                mode: "repositories",
                repositoryKeys: Array.from({ length: 17 }, (_, i) =>
                  TrimmedNonEmptyString.make(`repo:${i}`),
                ),
              },
              createdAt: IsoDateTime.make("2026-12-24T00:00:00.000Z"),
              updatedAt: IsoDateTime.make("2026-12-24T00:05:00.000Z"),
              updatedByEnvironmentId: EnvironmentId.make("env-peer-bad"),
              deletedAt: null,
              mergedIntoTagId: null,
            },
          ],
          repositoryTags: [],
        }),
      );
      assert.equal(invalidRemote.reason, "invalid");
    }).pipe(Effect.provide(makeTagLayer("env-default-scope"))),
  );

  it.effect("persists, preserves, updates, clears, and syncs semantic tag icons", () =>
    Effect.gen(function* () {
      const tags = yield* TagService.TagService;
      const created = yield* tags.create({
        id: TagId.make("tag-icon-1"),
        name: TagName.make("Beidou"),
        color: ProjectIconColor.make("gray"),
        icon: TagIconName.make("compass"),
      });
      assert.equal(created.icon, "compass");

      // Renaming without passing icon preserves the configured icon.
      const renamed = yield* tags.update({
        id: created.id,
        name: TagName.make("Beidou Core"),
      });
      assert.equal(renamed.icon, "compass");

      // Explicit null resets back to the default hash icon.
      const cleared = yield* tags.update({
        id: created.id,
        icon: null,
      });
      assert.equal(cleared.icon, null);

      const upserted = yield* tags.upsert({
        id: created.id,
        name: TagName.make("Beidou Core"),
        icon: TagIconName.make("terminal"),
      });
      assert.equal(upserted.icon, "terminal");
    }).pipe(Effect.provide(makeTagLayer("env-tag-icon"))),
  );
});
