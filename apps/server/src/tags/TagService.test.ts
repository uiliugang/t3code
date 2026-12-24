import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  IsoDateTime,
  normalizeTagName,
  ProjectIconColor,
  TagId,
  TagName,
  TrimmedNonEmptyString,
  type TagEntity,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TagService from "./TagService.ts";
import * as TagStore from "./TagStore.ts";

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
});
