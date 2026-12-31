import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as PartitionedSemaphore from "effect/PartitionedSemaphore";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";

export interface VcsRefsInvalidationTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd?: string;
}

export interface CachedVcsRefsInvalidationTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

export interface VcsRefsCacheState {
  readonly revision: number;
  readonly persistedCacheReadable: boolean;
}

function cwdCacheKey(environmentId: EnvironmentId, cwd: string): string {
  return JSON.stringify([environmentId, cwd]);
}

const stateByEnvironment = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<VcsRefsCacheState>({
    revision: 0,
    persistedCacheReadable: true,
  }).pipe(Atom.keepAlive, Atom.withLabel(`environment-data:vcs:list-refs-state:${environmentId}`)),
);

const stateByCwd = Atom.family((key: string) =>
  Atom.make<VcsRefsCacheState>({
    revision: 0,
    persistedCacheReadable: true,
  }).pipe(Atom.keepAlive, Atom.withLabel(`environment-data:vcs:list-refs-cwd-state:${key}`)),
);

const combinedStateByCwd = Atom.family((key: string) => {
  const [environmentId] = JSON.parse(key) as [EnvironmentId, string];
  return Atom.make((get): VcsRefsCacheState => {
    const envState = get(stateByEnvironment(environmentId));
    const cwdState = get(stateByCwd(key));
    return {
      revision: envState.revision + cwdState.revision,
      persistedCacheReadable: envState.persistedCacheReadable && cwdState.persistedCacheReadable,
    };
  }).pipe(Atom.withLabel(`environment-data:vcs:list-refs-effective-state:${key}`));
});

const persistenceLock = PartitionedSemaphore.makeUnsafe<EnvironmentId>({ permits: 1 });

interface EnvironmentRepositoryIndex {
  readonly repoByCwd: Map<string, string>;
  readonly cwdsByRepo: Map<string, Set<string>>;
}

const repositoryIndexByRegistry = new WeakMap<
  AtomRegistry.AtomRegistry,
  Map<EnvironmentId, EnvironmentRepositoryIndex>
>();

const cachedCwdsByRegistry = new WeakMap<
  AtomRegistry.AtomRegistry,
  Map<EnvironmentId, Set<string>>
>();

/**
 * Environments whose in-memory checkout set mirrors every key persisted on disk. Hydration is
 * per registry so a fresh session cannot skip disk deletes for rows an older session wrote.
 */
const hydratedEnvironmentsByRegistry = new WeakMap<AtomRegistry.AtomRegistry, Set<EnvironmentId>>();

function isVcsRefsCacheHydrated(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): boolean {
  return hydratedEnvironmentsByRegistry.get(registry)?.has(environmentId) ?? false;
}

/** The in-memory checkout set now matches every row stored for the environment. */
export function markVcsRefsCacheHydrated(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): void {
  let hydrated = hydratedEnvironmentsByRegistry.get(registry);
  if (hydrated === undefined) {
    hydrated = new Set();
    hydratedEnvironmentsByRegistry.set(registry, hydrated);
  }
  hydrated.add(environmentId);
}

function cachedCwdSet(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): Set<string> | undefined {
  return cachedCwdsByRegistry.get(registry)?.get(environmentId);
}

/** Records a checkout whose refs were loaded from or saved to the persistent cache. */
export function recordVcsRefsCached(
  registry: AtomRegistry.AtomRegistry,
  target: CachedVcsRefsInvalidationTarget,
): void {
  let byEnvironment = cachedCwdsByRegistry.get(registry);
  if (byEnvironment === undefined) {
    byEnvironment = new Map();
    cachedCwdsByRegistry.set(registry, byEnvironment);
  }
  let cwds = byEnvironment.get(target.environmentId);
  if (cwds === undefined) {
    cwds = new Set();
    byEnvironment.set(target.environmentId, cwds);
  }
  cwds.add(target.cwd);
}

/** Forgets cached checkouts whose rows were removed or whose persisted cache is unreadable. */
export function forgetVcsRefsCached(
  registry: AtomRegistry.AtomRegistry,
  target: VcsRefsInvalidationTarget,
): void {
  const byEnvironment = cachedCwdsByRegistry.get(registry);
  if (byEnvironment === undefined) return;
  if (target.cwd === undefined) {
    byEnvironment.delete(target.environmentId);
    return;
  }
  const cwds = byEnvironment.get(target.environmentId);
  if (cwds === undefined) return;
  cwds.delete(target.cwd);
  if (cwds.size === 0) byEnvironment.delete(target.environmentId);
}

function repositoryIndexFor(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): EnvironmentRepositoryIndex {
  let byEnvironment = repositoryIndexByRegistry.get(registry);
  if (byEnvironment === undefined) {
    byEnvironment = new Map();
    repositoryIndexByRegistry.set(registry, byEnvironment);
  }
  let index = byEnvironment.get(environmentId);
  if (index === undefined) {
    index = { repoByCwd: new Map(), cwdsByRepo: new Map() };
    byEnvironment.set(environmentId, index);
  }
  return index;
}

/**
 * Records which Git repository (`repositoryId`, i.e. `gitCommonDir`) a checkout belongs to so
 * ref invalidations clear every linked worktree of that repository without evicting unrelated
 * repositories on the same machine.
 */
export function recordVcsCwdRepository(
  registry: AtomRegistry.AtomRegistry,
  target: CachedVcsRefsInvalidationTarget & { readonly repositoryId: string },
): void {
  const index = repositoryIndexFor(registry, target.environmentId);
  const previousRepo = index.repoByCwd.get(target.cwd);
  if (previousRepo === target.repositoryId) return;
  if (previousRepo !== undefined) {
    const previousMembers = index.cwdsByRepo.get(previousRepo);
    previousMembers?.delete(target.cwd);
    if (previousMembers?.size === 0) index.cwdsByRepo.delete(previousRepo);
  }
  index.repoByCwd.set(target.cwd, target.repositoryId);
  let members = index.cwdsByRepo.get(target.repositoryId);
  if (members === undefined) {
    members = new Set();
    index.cwdsByRepo.set(target.repositoryId, members);
  }
  members.add(target.cwd);
}

function resolveAffectedRepositoryCwds(
  registry: AtomRegistry.AtomRegistry,
  target: CachedVcsRefsInvalidationTarget,
): ReadonlyArray<string> | null {
  const index = repositoryIndexByRegistry.get(registry)?.get(target.environmentId);
  const repositoryId = index?.repoByCwd.get(target.cwd);
  if (repositoryId === undefined) return null;
  const members = index?.cwdsByRepo.get(repositoryId);
  if (members === undefined || members.size === 0) return [target.cwd];
  return members.has(target.cwd) ? [...members] : [...members, target.cwd];
}

export function vcsRefsEnvironmentCacheStateAtom(environmentId: EnvironmentId) {
  return stateByEnvironment(environmentId);
}

export function vcsRefsCwdCacheStateAtom(target: CachedVcsRefsInvalidationTarget) {
  return stateByCwd(cwdCacheKey(target.environmentId, target.cwd));
}

export function vcsRefsCacheStateAtom(target: VcsRefsInvalidationTarget) {
  return target.cwd === undefined
    ? stateByEnvironment(target.environmentId)
    : combinedStateByCwd(cwdCacheKey(target.environmentId, target.cwd));
}

export function invalidateVcsRefs(
  registry: AtomRegistry.AtomRegistry,
  target: VcsRefsInvalidationTarget,
  persistedCacheReadable?: boolean,
): void {
  if (target.cwd === undefined) {
    registry.update(stateByEnvironment(target.environmentId), (state) => ({
      revision: state.revision + 1,
      persistedCacheReadable: persistedCacheReadable ?? state.persistedCacheReadable,
    }));
    return;
  }
  registry.update(stateByCwd(cwdCacheKey(target.environmentId, target.cwd)), (state) => ({
    revision: state.revision + 1,
    persistedCacheReadable: persistedCacheReadable ?? state.persistedCacheReadable,
  }));
}

export function withVcsRefsPersistenceLock<A, E, R>(
  environmentId: EnvironmentId,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return persistenceLock.withPermit(environmentId)(effect);
}

/**
 * Clearing first prevents the restarted stream from rehydrating the invalidated
 * snapshot. A refresh that wins the lock is cleared afterward; one that loses
 * observes the new revision and cannot repersist its pre-mutation result.
 */
const clearCachedVcsRefs = Effect.fn("VcsRefsState.invalidateCached")(function* (
  registry: AtomRegistry.AtomRegistry,
  target: CachedVcsRefsInvalidationTarget,
  updateDigests: (affectedCwds: ReadonlyArray<string> | null) => void,
) {
  const cache = yield* Persistence.EnvironmentCacheStore;
  yield* withVcsRefsPersistenceLock(
    target.environmentId,
    Effect.gen(function* () {
      const affectedCwds = resolveAffectedRepositoryCwds(registry, target);
      let hydrated = isVcsRefsCacheHydrated(registry, target.environmentId);
      if (!hydrated && cache.listVcsRefsCwds !== undefined) {
        const listed = yield* cache.listVcsRefsCwds(target.environmentId).pipe(
          Effect.map((cwds) => ({ ok: true as const, cwds })),
          Effect.catch((error) =>
            Effect.logWarning("Could not list cached Git refs.").pipe(
              Effect.annotateLogs({
                environmentId: target.environmentId,
                ...safeErrorLogAttributes(error),
              }),
              Effect.as({ ok: false as const, cwds: [] as ReadonlyArray<string> }),
            ),
          ),
        );
        if (listed.ok) {
          for (const cwd of listed.cwds) {
            recordVcsRefsCached(registry, { environmentId: target.environmentId, cwd });
          }
          markVcsRefsCacheHydrated(registry, target.environmentId);
          hydrated = true;
        }
      }
      const cachedCwds = cachedCwdSet(registry, target.environmentId);
      if (affectedCwds === null) {
        // A hydrated empty set proves no persisted row exists, so the readwrite clear is noise.
        if (hydrated && (cachedCwds === undefined || cachedCwds.size === 0)) {
          updateDigests(null);
          invalidateVcsRefs(registry, { environmentId: target.environmentId }, true);
          return;
        }
        const persistedCacheReadable = yield* cache.clearVcsRefs(target.environmentId).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logWarning("Could not remove invalidated cached Git refs.").pipe(
              Effect.annotateLogs({
                environmentId: target.environmentId,
                cwd: target.cwd,
                ...safeErrorLogAttributes(error),
              }),
              Effect.as(false),
            ),
          ),
        );
        if (persistedCacheReadable) {
          forgetVcsRefsCached(registry, { environmentId: target.environmentId });
          markVcsRefsCacheHydrated(registry, target.environmentId);
        }
        updateDigests(null);
        invalidateVcsRefs(
          registry,
          { environmentId: target.environmentId },
          persistedCacheReadable,
        );
        return;
      }

      const cachedAffected: Array<string> = [];
      const uncachedAffected: Array<string> = [];
      for (const memberCwd of affectedCwds) {
        if (!hydrated || cachedCwds?.has(memberCwd) === true) cachedAffected.push(memberCwd);
        else uncachedAffected.push(memberCwd);
      }
      if (cachedAffected.length === 0) {
        updateDigests(affectedCwds);
        for (const memberCwd of affectedCwds) {
          invalidateVcsRefs(
            registry,
            { environmentId: target.environmentId, cwd: memberCwd },
            hydrated,
          );
        }
        return;
      }

      const batchSucceeded = yield* cache.removeVcsRefsBatch !== undefined
        ? cache.removeVcsRefsBatch(target.environmentId, cachedAffected).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("Could not remove invalidated cached Git refs.").pipe(
                Effect.annotateLogs({
                  environmentId: target.environmentId,
                  cwds: cachedAffected,
                  ...safeErrorLogAttributes(error),
                }),
                Effect.as(false),
              ),
            ),
          )
        : Effect.forEach(
            cachedAffected,
            (memberCwd) =>
              cache.removeVcsRefs(target.environmentId, memberCwd).pipe(
                Effect.as(true),
                Effect.catch((error) =>
                  Effect.logWarning("Could not remove invalidated cached Git refs.").pipe(
                    Effect.annotateLogs({
                      environmentId: target.environmentId,
                      cwd: memberCwd,
                      ...safeErrorLogAttributes(error),
                    }),
                    Effect.as(false),
                  ),
                ),
              ),
            { concurrency: "unbounded" },
          ).pipe(Effect.map((results) => results.every(Boolean)));
      if (batchSucceeded) {
        for (const memberCwd of cachedAffected) {
          forgetVcsRefsCached(registry, {
            environmentId: target.environmentId,
            cwd: memberCwd,
          });
        }
      }
      updateDigests(affectedCwds);
      for (const memberCwd of cachedAffected) {
        invalidateVcsRefs(
          registry,
          { environmentId: target.environmentId, cwd: memberCwd },
          batchSucceeded,
        );
      }
      for (const memberCwd of uncachedAffected) {
        invalidateVcsRefs(
          registry,
          { environmentId: target.environmentId, cwd: memberCwd },
          hydrated,
        );
      }
    }),
  );
});

export const invalidateCachedVcsRefs = (
  registry: AtomRegistry.AtomRegistry,
  target: CachedVcsRefsInvalidationTarget,
) =>
  clearCachedVcsRefs(registry, target, (affectedCwds) => {
    const digestsAtom = refsDigestsByEnvironment(target.environmentId);
    if (affectedCwds === null) {
      registry.set(digestsAtom, new Map());
      return;
    }
    registry.update(digestsAtom, (digests) => {
      const next = new Map(digests);
      for (const memberCwd of affectedCwds) next.delete(memberCwd);
      return next;
    });
  });

// Ref digests from each cwd's last status refresh; cleared when ref-changing commands settle.
const refsDigestsByEnvironment = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<ReadonlyMap<string, string>>(new Map()).pipe(
    Atom.keepAlive,
    Atom.withLabel(`environment-data:vcs:refs-digests:${environmentId}`),
  ),
);

/** Skips the branch list reload when a status refresh saw the same refs as the last one. */
export const invalidateCachedVcsRefsIfChanged = Effect.fn("VcsRefsState.invalidateCachedIfChanged")(
  function* (
    registry: AtomRegistry.AtomRegistry,
    target: CachedVcsRefsInvalidationTarget,
    refsDigest: string | undefined,
    startedAtRevision?: number,
  ) {
    const digestsAtom = refsDigestsByEnvironment(target.environmentId);
    const isStale = () =>
      startedAtRevision !== undefined &&
      registry.get(vcsRefsCacheStateAtom(target)).revision !== startedAtRevision;
    if (
      refsDigest !== undefined &&
      registry.get(digestsAtom).get(target.cwd) === refsDigest &&
      !isStale()
    ) {
      return;
    }
    yield* clearCachedVcsRefs(registry, target, (affectedCwds) => {
      registry.update(digestsAtom, (digests) => {
        const next = new Map(digests);
        if (affectedCwds !== null) {
          for (const memberCwd of affectedCwds) {
            if (memberCwd !== target.cwd) next.delete(memberCwd);
          }
        }
        if (refsDigest === undefined || isStale()) next.delete(target.cwd);
        else next.set(target.cwd, refsDigest);
        return next;
      });
    });
  },
);
