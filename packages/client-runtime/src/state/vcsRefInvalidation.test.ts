import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AtomRegistry } from "effect/reactivity";

import * as Persistence from "../platform/persistence.ts";
import {
  invalidateCachedVcsRefs,
  invalidateCachedVcsRefsIfChanged,
  invalidateVcsRefs,
  recordVcsCwdRepository,
  recordVcsRefsCached,
  vcsRefsCacheStateAtom,
} from "./vcsRefInvalidation.ts";

function makeCacheLayer(
  options: {
    readonly batch?: boolean;
    readonly listKeys?: boolean;
    readonly diskCwds?: ReadonlyArray<string>;
    readonly listFails?: boolean;
  } = {},
) {
  const removed: Array<readonly [EnvironmentId, string]> = [];
  const batchRemoved: Array<readonly [EnvironmentId, ReadonlyArray<string>]> = [];
  const cleared: Array<EnvironmentId> = [];
  const layer = Layer.succeed(Persistence.EnvironmentCacheStore, {
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadTags: () => Effect.succeedNone,
    saveTags: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: (environmentId, cwd) =>
      Effect.sync(() => {
        removed.push([environmentId, cwd]);
      }),
    ...(options.batch === false
      ? {}
      : {
          removeVcsRefsBatch: (environmentId: EnvironmentId, cwds: ReadonlyArray<string>) =>
            Effect.sync(() => {
              batchRemoved.push([environmentId, [...cwds]]);
            }),
        }),
    clearVcsRefs: (environmentId) =>
      Effect.sync(() => {
        cleared.push(environmentId);
      }),
    ...(options.listKeys === false
      ? {}
      : {
          listVcsRefsCwds: (environmentId: EnvironmentId) =>
            options.listFails === true
              ? Effect.fail(
                  new Persistence.ConnectionPersistenceError({
                    operation: "load-vcs-refs",
                    message: `Could not list cached checkouts for ${environmentId}.`,
                  }),
                )
              : Effect.succeed(options.diskCwds ?? []),
        }),
    clear: () => Effect.void,
  });
  return { layer, removed, batchRemoved, cleared };
}

describe("vcsRefInvalidation", () => {
  it.effect("invalidates only cached linked worktrees of the same repository in one batch", () =>
    Effect.gen(function* () {
      const envId = EnvironmentId.make("env-1");
      const registry = AtomRegistry.make();
      const { layer, removed, batchRemoved, cleared } = makeCacheLayer();

      recordVcsCwdRepository(registry, {
        environmentId: envId,
        cwd: "/repo-a",
        repositoryId: "/repo-a/.git",
      });
      recordVcsCwdRepository(registry, {
        environmentId: envId,
        cwd: "/repo-a-wt",
        repositoryId: "/repo-a/.git",
      });
      recordVcsCwdRepository(registry, {
        environmentId: envId,
        cwd: "/repo-b",
        repositoryId: "/repo-b/.git",
      });
      recordVcsRefsCached(registry, { environmentId: envId, cwd: "/repo-a" });
      recordVcsRefsCached(registry, { environmentId: envId, cwd: "/repo-a-wt" });
      recordVcsRefsCached(registry, { environmentId: envId, cwd: "/repo-b" });

      yield* invalidateCachedVcsRefs(registry, {
        environmentId: envId,
        cwd: "/repo-a-wt",
      }).pipe(Effect.provide(layer));

      expect(cleared).toEqual([]);
      expect(removed).toEqual([]);
      expect(batchRemoved).toEqual([[envId, ["/repo-a", "/repo-a-wt"]]]);
      expect(
        registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" })).revision,
      ).toBe(1);
      expect(
        registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a-wt" })).revision,
      ).toBe(1);
      expect(
        registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-b" })).revision,
      ).toBe(0);
      expect(registry.get(vcsRefsCacheStateAtom({ environmentId: envId })).revision).toBe(0);
      expect(
        registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" }))
          .persistedCacheReadable,
      ).toBe(true);
    }),
  );

  it.effect("falls back to per-cwd removals when the cache store has no batch method", () =>
    Effect.gen(function* () {
      const envId = EnvironmentId.make("env-fallback");
      const registry = AtomRegistry.make();
      const { layer, removed, batchRemoved } = makeCacheLayer({ batch: false });

      recordVcsCwdRepository(registry, {
        environmentId: envId,
        cwd: "/repo-a",
        repositoryId: "/repo-a/.git",
      });
      recordVcsCwdRepository(registry, {
        environmentId: envId,
        cwd: "/repo-a-wt",
        repositoryId: "/repo-a/.git",
      });
      recordVcsRefsCached(registry, { environmentId: envId, cwd: "/repo-a" });
      recordVcsRefsCached(registry, { environmentId: envId, cwd: "/repo-a-wt" });

      yield* invalidateCachedVcsRefs(registry, {
        environmentId: envId,
        cwd: "/repo-a",
      }).pipe(Effect.provide(layer));

      expect(batchRemoved).toEqual([]);
      expect(removed).toEqual([
        [envId, "/repo-a"],
        [envId, "/repo-a-wt"],
      ]);
      expect(
        registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" }))
          .persistedCacheReadable,
      ).toBe(true);
    }),
  );

  it.effect("skips IDB delete for affected checkouts that were never cached", () =>
    Effect.gen(function* () {
      const envId = EnvironmentId.make("env-uncached");
      const registry = AtomRegistry.make();
      const { layer, removed, batchRemoved, cleared } = makeCacheLayer();

      recordVcsCwdRepository(registry, {
        environmentId: envId,
        cwd: "/repo-a",
        repositoryId: "/repo-a/.git",
      });
      recordVcsCwdRepository(registry, {
        environmentId: envId,
        cwd: "/repo-a-wt",
        repositoryId: "/repo-a/.git",
      });
      recordVcsRefsCached(registry, { environmentId: envId, cwd: "/repo-a" });

      yield* invalidateCachedVcsRefs(registry, {
        environmentId: envId,
        cwd: "/repo-a",
      }).pipe(Effect.provide(layer));

      // Only the cached checkout is removed; the uncached linked worktree never hit IDB.
      expect(cleared).toEqual([]);
      expect(removed).toEqual([]);
      expect(batchRemoved).toEqual([[envId, ["/repo-a"]]]);
      expect(
        registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" }))
          .persistedCacheReadable,
      ).toBe(true);
      expect(
        registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a-wt" }))
          .persistedCacheReadable,
      ).toBe(true);
      expect(
        registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a-wt" })).revision,
      ).toBe(1);
    }),
  );

  it.effect(
    "still updates digests and bumps revisions without deleting when no affected checkout is cached",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-none-cached");
        const registry = AtomRegistry.make();
        const { layer, removed, batchRemoved, cleared } = makeCacheLayer();

        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-a",
          repositoryId: "/repo-a/.git",
        });

        yield* invalidateCachedVcsRefs(registry, {
          environmentId: envId,
          cwd: "/repo-a",
        }).pipe(Effect.provide(layer));

        expect(cleared).toEqual([]);
        expect(removed).toEqual([]);
        expect(batchRemoved).toEqual([]);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" })),
        ).toMatchObject({ revision: 1, persistedCacheReadable: true });
      }),
  );

  it.effect("skips environment-wide clear when hydration confirms nothing is cached", () =>
    Effect.gen(function* () {
      const envId = EnvironmentId.make("env-2");
      const registry = AtomRegistry.make();
      const { layer, removed, batchRemoved, cleared } = makeCacheLayer();

      recordVcsCwdRepository(registry, {
        environmentId: envId,
        cwd: "/repo-a",
        repositoryId: "/repo-a/.git",
      });

      yield* invalidateCachedVcsRefs(registry, {
        environmentId: envId,
        cwd: "/unknown-wt",
      }).pipe(Effect.provide(layer));

      expect(cleared).toEqual([]);
      expect(removed).toEqual([]);
      expect(batchRemoved).toEqual([]);
      expect(registry.get(vcsRefsCacheStateAtom({ environmentId: envId }))).toMatchObject({
        revision: 1,
        persistedCacheReadable: true,
      });
      expect(
        registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" })).revision,
      ).toBe(1);
    }),
  );

  it.effect("clears environment-wide cache once when cached checkouts exist", () =>
    Effect.gen(function* () {
      const envId = EnvironmentId.make("env-clear");
      const registry = AtomRegistry.make();
      const { layer, cleared } = makeCacheLayer();

      recordVcsRefsCached(registry, { environmentId: envId, cwd: "/repo-a" });
      yield* invalidateCachedVcsRefs(registry, {
        environmentId: envId,
        cwd: "/unknown-wt",
      }).pipe(Effect.provide(layer));

      expect(cleared).toEqual([envId]);
      expect(registry.get(vcsRefsCacheStateAtom({ environmentId: envId }))).toMatchObject({
        revision: 1,
        persistedCacheReadable: true,
      });

      // The cleared rows are forgotten, so a second unknown checkout skips IDB as well.
      yield* invalidateCachedVcsRefs(registry, {
        environmentId: envId,
        cwd: "/unknown-wt",
      }).pipe(Effect.provide(layer));

      expect(cleared).toEqual([envId]);
      expect(registry.get(vcsRefsCacheStateAtom({ environmentId: envId }))).toMatchObject({
        revision: 2,
        persistedCacheReadable: true,
      });
    }),
  );

  it.effect(
    "hydrates persisted checkouts from the cache before invalidating in a new session",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-hydrate");
        const registry = AtomRegistry.make();
        const { layer, removed, batchRemoved, cleared } = makeCacheLayer({
          diskCwds: ["/repo-a"],
        });

        // An earlier session persisted /repo-a; this session has not touched it in memory yet.
        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-a",
          repositoryId: "/repo-a/.git",
        });

        yield* invalidateCachedVcsRefs(registry, {
          environmentId: envId,
          cwd: "/repo-a",
        }).pipe(Effect.provide(layer));

        expect(cleared).toEqual([]);
        expect(removed).toEqual([]);
        expect(batchRemoved).toEqual([[envId, ["/repo-a"]]]);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" }))
            .persistedCacheReadable,
        ).toBe(true);
      }),
  );

  it.effect(
    "triggers no readwrite delete for a checkout the hydrated cache confirms is absent",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-hydrated-absent");
        const registry = AtomRegistry.make();
        const { layer, removed, batchRemoved, cleared } = makeCacheLayer({ diskCwds: [] });

        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-a",
          repositoryId: "/repo-a/.git",
        });

        yield* invalidateCachedVcsRefs(registry, {
          environmentId: envId,
          cwd: "/repo-a",
        }).pipe(Effect.provide(layer));

        expect(cleared).toEqual([]);
        expect(removed).toEqual([]);
        expect(batchRemoved).toEqual([]);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" })),
        ).toMatchObject({ revision: 1, persistedCacheReadable: true });
      }),
  );

  it.effect(
    "conservatively deletes affected worktrees when hydration listing fails for a known repository",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-known-repo-list-fail");
        const registry = AtomRegistry.make();
        const { layer, removed, batchRemoved, cleared } = makeCacheLayer({ listFails: true });

        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-a",
          repositoryId: "/repo-a/.git",
        });
        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-a-wt",
          repositoryId: "/repo-a/.git",
        });

        yield* invalidateCachedVcsRefs(registry, {
          environmentId: envId,
          cwd: "/repo-a",
        }).pipe(Effect.provide(layer));

        expect(cleared).toEqual([]);
        expect(removed).toEqual([]);
        expect(batchRemoved).toEqual([[envId, ["/repo-a", "/repo-a-wt"]]]);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" }))
            .persistedCacheReadable,
        ).toBe(true);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a-wt" }))
            .persistedCacheReadable,
        ).toBe(true);
      }),
  );

  it.effect(
    "conservatively deletes affected worktrees when listVcsRefsCwds is unavailable for a known repository",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-known-repo-no-list");
        const registry = AtomRegistry.make();
        const { layer, removed, batchRemoved, cleared } = makeCacheLayer({ listKeys: false });

        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-a",
          repositoryId: "/repo-a/.git",
        });
        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-a-wt",
          repositoryId: "/repo-a/.git",
        });

        yield* invalidateCachedVcsRefs(registry, {
          environmentId: envId,
          cwd: "/repo-a",
        }).pipe(Effect.provide(layer));

        expect(cleared).toEqual([]);
        expect(removed).toEqual([]);
        expect(batchRemoved).toEqual([[envId, ["/repo-a", "/repo-a-wt"]]]);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" }))
            .persistedCacheReadable,
        ).toBe(true);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a-wt" }))
            .persistedCacheReadable,
        ).toBe(true);
      }),
  );

  it.effect("falls back to clearing disk rows when listing persisted checkouts fails", () =>
    Effect.gen(function* () {
      const envId = EnvironmentId.make("env-hydrate-fail");
      const registry = AtomRegistry.make();
      const { layer, cleared } = makeCacheLayer({ listFails: true });

      yield* invalidateCachedVcsRefs(registry, {
        environmentId: envId,
        cwd: "/unknown-wt",
      }).pipe(Effect.provide(layer));

      expect(cleared).toEqual([envId]);
      expect(registry.get(vcsRefsCacheStateAtom({ environmentId: envId }))).toMatchObject({
        revision: 1,
        persistedCacheReadable: true,
      });
    }),
  );

  it.effect(
    "bumps all checkouts on environment-wide invalidation and preserves unrelated digests on scoped digest updates",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-3");
        const registry = AtomRegistry.make();
        const { layer, removed, batchRemoved, cleared } = makeCacheLayer();

        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-a",
          repositoryId: "/repo-a/.git",
        });
        recordVcsCwdRepository(registry, {
          environmentId: envId,
          cwd: "/repo-b",
          repositoryId: "/repo-b/.git",
        });
        recordVcsRefsCached(registry, { environmentId: envId, cwd: "/repo-a" });
        recordVcsRefsCached(registry, { environmentId: envId, cwd: "/repo-b" });

        yield* invalidateCachedVcsRefsIfChanged(
          registry,
          { environmentId: envId, cwd: "/repo-a" },
          "digest-a-1",
        ).pipe(Effect.provide(layer));
        yield* invalidateCachedVcsRefsIfChanged(
          registry,
          { environmentId: envId, cwd: "/repo-b" },
          "digest-b-1",
        ).pipe(Effect.provide(layer));
        // Changing repo-a's digest must not clear repo-b's digest or revision.
        yield* invalidateCachedVcsRefsIfChanged(
          registry,
          { environmentId: envId, cwd: "/repo-a" },
          "digest-a-2",
        ).pipe(Effect.provide(layer));
        yield* invalidateCachedVcsRefsIfChanged(
          registry,
          { environmentId: envId, cwd: "/repo-b" },
          "digest-b-1",
        ).pipe(Effect.provide(layer));

        expect(cleared).toEqual([]);
        expect(removed).toEqual([]);
        expect(batchRemoved).toEqual([
          [envId, ["/repo-a"]],
          [envId, ["/repo-b"]],
        ]);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" })).revision,
        ).toBe(2);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-b" })).revision,
        ).toBe(1);

        invalidateVcsRefs(registry, { environmentId: envId });
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-a" })).revision,
        ).toBe(3);
        expect(
          registry.get(vcsRefsCacheStateAtom({ environmentId: envId, cwd: "/repo-b" })).revision,
        ).toBe(2);
      }),
  );
});
