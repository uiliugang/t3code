import { SkillManagerError, type SkillDigest, type SkillId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";

const SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const CLAUDE_PLUGIN_MANIFEST = `${JSON.stringify({ name: "t3", version: "1.0.0" }, null, 2)}\n`;
const encodeManifestJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isSkillManagerError = Schema.is(SkillManagerError);

export function formatSkillVersionKey(skillId: string, digest: string): string {
  return `${skillId}/${digest}`;
}

export interface SkillVersionRootEntry {
  readonly skillId: SkillId;
  readonly digest: SkillDigest;
  readonly packageDir?: string | undefined;
}

export interface SkillProjectionEntry extends SkillVersionRootEntry {
  readonly declaredName: string;
}

export interface ProjectionLease {
  readonly projectionKey: string;
  readonly directory: string;
  readonly manifestHash: string;
  readonly versionKeys: ReadonlySet<string>;
}

export interface CodexVersionRootsLease {
  readonly roots: ReadonlyArray<string>;
  readonly versionKeys: ReadonlySet<string>;
}

export interface SkillProjectionLeaseSnapshot {
  readonly activeVersions: ReadonlySet<string>;
  readonly activeProjections: ReadonlySet<string>;
  readonly projectionReleasedAt: ReadonlyMap<string, number>;
}

const mapProjectionError =
  (operation: string) =>
  (cause: unknown): SkillManagerError =>
    isSkillManagerError(cause) ? cause : new SkillManagerError({ operation, reason: "io", cause });

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export class SkillProjectionRegistry extends Context.Service<
  SkillProjectionRegistry,
  {
    readonly leaseClaudePluginProjection: (
      skills: ReadonlyArray<SkillProjectionEntry>,
    ) => Effect.Effect<ProjectionLease, SkillManagerError, Scope.Scope>;
    readonly leasePiProjection: (
      skills: ReadonlyArray<SkillProjectionEntry>,
    ) => Effect.Effect<ProjectionLease, SkillManagerError, Scope.Scope>;
    readonly leaseCodexVersionRoots: (
      entries: ReadonlyArray<SkillVersionRootEntry>,
    ) => Effect.Effect<CodexVersionRootsLease, SkillManagerError, Scope.Scope>;
    readonly filterHealthyEntries?: <E extends SkillProjectionEntry>(
      kind: "claude" | "pi" | "codex",
      entries: ReadonlyArray<E>,
    ) => Effect.Effect<{
      readonly healthy: ReadonlyArray<E>;
      readonly dropped: ReadonlyArray<{ readonly entry: E; readonly reason: string }>;
    }>;
    readonly activeLeasedVersions: Effect.Effect<ReadonlySet<string>>;
    readonly activeLeasedProjections: Effect.Effect<ReadonlySet<string>>;
    readonly releasedProjections: Effect.Effect<ReadonlyMap<string, number>>;
    readonly getProjectionReleasedAt: (projectionKey: string) => Effect.Effect<number | null>;
    readonly leaseSnapshot: Effect.Effect<SkillProjectionLeaseSnapshot>;
    readonly pruneProjectionIfUnleased: <A, E, R>(
      projectionKey: string,
      nowMs: number,
      graceMs: number,
      remove: Effect.Effect<A, E, R>,
      options?: { readonly fallbackReleasedAtMs?: number | undefined },
    ) => Effect.Effect<boolean, E, R>;
    readonly pruneVersionIfUnleased: <A, E, R>(
      versionKey: string,
      remove: Effect.Effect<A, E, R>,
    ) => Effect.Effect<boolean, E, R>;
  }
>()("t3/skills/SkillProjectionRegistry") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const digester = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;

  const skillsRoot = path.join(config.stateDir, "skills");
  const versionsRoot = path.join(skillsRoot, "versions");
  const projectionsRoot = path.join(skillsRoot, "projections");

  const lock = Semaphore.makeUnsafe(1);
  const projectionRefCounts = new Map<string, number>();
  const versionRefCounts = new Map<string, number>();
  const projectionReleasedAt = new Map<string, number>();

  const incrementLeases = (
    projectionKey: string | null,
    versionKeys: ReadonlySet<string>,
  ): void => {
    if (projectionKey !== null) {
      projectionRefCounts.set(projectionKey, (projectionRefCounts.get(projectionKey) ?? 0) + 1);
      projectionReleasedAt.delete(projectionKey);
    }
    for (const versionKey of versionKeys) {
      versionRefCounts.set(versionKey, (versionRefCounts.get(versionKey) ?? 0) + 1);
    }
  };

  const decrementLeases = (
    projectionKey: string | null,
    versionKeys: ReadonlySet<string>,
    releasedAtMs: number,
  ): void => {
    if (projectionKey !== null) {
      const next = (projectionRefCounts.get(projectionKey) ?? 0) - 1;
      if (next <= 0) {
        projectionRefCounts.delete(projectionKey);
        projectionReleasedAt.set(projectionKey, releasedAtMs);
      } else {
        projectionRefCounts.set(projectionKey, next);
      }
    }
    for (const versionKey of versionKeys) {
      const next = (versionRefCounts.get(versionKey) ?? 0) - 1;
      if (next <= 0) {
        versionRefCounts.delete(versionKey);
      } else {
        versionRefCounts.set(versionKey, next);
      }
    }
  };

  // Lease helpers share the enclosing SkillProjectionRegistry operation span.
  const resolveVersionDir = Effect.fnUntraced(function* (entry: SkillVersionRootEntry) {
    if (!SAFE_SEGMENT_PATTERN.test(entry.skillId) || !SAFE_SEGMENT_PATTERN.test(entry.digest)) {
      return yield* new SkillManagerError({
        operation: "projection",
        reason: "invalid-package",
      });
    }
    const candidate = entry.packageDir ?? path.join(versionsRoot, entry.skillId, entry.digest);
    const stat = yield* fs.stat(candidate).pipe(Effect.option);
    if (stat._tag === "None" || stat.value.type !== "Directory") {
      return yield* new SkillManagerError({
        operation: "projection",
        reason: "not-found",
      });
    }
    const skillMdStat = yield* fs.stat(path.join(candidate, "SKILL.md")).pipe(Effect.option);
    if (skillMdStat._tag === "None" || skillMdStat.value.type !== "File") {
      return yield* new SkillManagerError({
        operation: "projection",
        reason: "invalid-package",
      });
    }
    return yield* fs.realPath(candidate);
  });

  const filterHealthyEntries = Effect.fn("SkillProjectionRegistry.filterHealthyEntries")(function* <
    E extends SkillProjectionEntry,
  >(kind: "claude" | "pi" | "codex", entries: ReadonlyArray<E>) {
    const healthy: Array<E> = [];
    const dropped: Array<{ readonly entry: E; readonly reason: string }> = [];
    const seenNames = new Set<string>();
    const ordered =
      kind === "codex"
        ? entries
        : [...entries].sort(
            (left, right) =>
              compareStrings(left.declaredName, right.declaredName) ||
              compareStrings(left.skillId, right.skillId) ||
              compareStrings(left.digest, right.digest),
          );
    for (const entry of ordered) {
      if (kind !== "codex") {
        if (!SAFE_SEGMENT_PATTERN.test(entry.declaredName)) {
          dropped.push({ entry, reason: "invalid-declared-name" });
          continue;
        }
        const lower = entry.declaredName.toLowerCase();
        if (seenNames.has(lower)) {
          dropped.push({ entry, reason: "duplicate-declared-name" });
          continue;
        }
      }
      const resolved = yield* resolveVersionDir(entry).pipe(Effect.result);
      if (resolved._tag === "Failure") {
        const failure = resolved.failure;
        dropped.push({
          entry,
          reason: isSkillManagerError(failure) ? failure.reason : "io",
        });
        continue;
      }
      if (kind !== "codex") {
        seenNames.add(entry.declaredName.toLowerCase());
      }
      healthy.push(entry);
    }
    return { healthy, dropped };
  });

  const computeManifestHash = Effect.fnUntraced(function* (payload: unknown) {
    const serialized = yield* encodeManifestJson(payload);
    const encoded = new TextEncoder().encode(serialized);
    const digest = yield* digester.digest(Digest.sha256, encoded).pipe(Effect.orDie);
    return Hex.encode(digest).slice(0, 24);
  });

  const linkTargetFor = Effect.fnUntraced(function* (
    linkParentDir: string,
    resolvedTargetDir: string,
  ) {
    const realSkillsRoot = yield* fs
      .realPath(skillsRoot)
      .pipe(Effect.orElseSucceed(() => path.resolve(skillsRoot)));
    if (resolvedTargetDir.startsWith(realSkillsRoot + path.sep)) {
      const realLinkParent = path.join(realSkillsRoot, path.relative(skillsRoot, linkParentDir));
      return path.relative(realLinkParent, resolvedTargetDir);
    }
    return resolvedTargetDir;
  });

  const leaseDirectoryProjection = Effect.fnUntraced(function* (
    kind: "claude" | "pi",
    skills: ReadonlyArray<SkillProjectionEntry>,
  ) {
    const seenNames = new Set<string>();
    const sorted = [...skills].sort(
      (left, right) =>
        compareStrings(left.declaredName, right.declaredName) ||
        compareStrings(left.skillId, right.skillId) ||
        compareStrings(left.digest, right.digest),
    );
    for (const entry of sorted) {
      if (!SAFE_SEGMENT_PATTERN.test(entry.declaredName)) {
        return yield* new SkillManagerError({
          operation: "projection",
          reason: "invalid-package",
        });
      }
      const lower = entry.declaredName.toLowerCase();
      if (seenNames.has(lower)) {
        return yield* new SkillManagerError({
          operation: "projection",
          reason: "conflict",
        });
      }
      seenNames.add(lower);
    }

    return yield* Effect.acquireRelease(
      lock.withPermits(1)(
        Effect.gen(function* () {
          const resolvedEntries: Array<{
            readonly skillId: SkillId;
            readonly digest: SkillDigest;
            readonly declaredName: string;
            readonly targetDir: string;
            readonly versionKey: string;
          }> = [];
          for (const entry of sorted) {
            const targetDir = yield* resolveVersionDir(entry);
            resolvedEntries.push({
              skillId: entry.skillId,
              digest: entry.digest,
              declaredName: entry.declaredName,
              targetDir,
              versionKey: formatSkillVersionKey(entry.skillId, entry.digest),
            });
          }

          const manifestHash = yield* computeManifestHash({
            kind,
            ...(kind === "claude" ? { plugin: "t3", version: "1.0.0" } : {}),
            entries: resolvedEntries.map((entry) => [
              entry.declaredName,
              entry.skillId,
              entry.digest,
              entry.targetDir,
            ]),
          });
          const projectionKey = `${kind}-${manifestHash}`;
          const projectionDir = path.join(projectionsRoot, projectionKey);
          const versionKeys = new Set(resolvedEntries.map((entry) => entry.versionKey));

          // Hold refcounts before materializing so concurrent GC cannot race with directory creation.
          incrementLeases(projectionKey, versionKeys);
          const materialize = Effect.gen(function* () {
            const readyMarker =
              kind === "claude"
                ? path.join(projectionDir, ".claude-plugin", "plugin.json")
                : projectionDir;
            if (yield* fs.exists(readyMarker)) {
              return;
            }
            yield* fs.makeDirectory(projectionsRoot, { recursive: true });
            const tempDir = path.join(
              projectionsRoot,
              `.tmp-${projectionKey}-${yield* random.uuidV4().pipe(Effect.orDie)}`,
            );
            yield* Effect.gen(function* () {
              yield* fs.makeDirectory(tempDir, { recursive: true });
              let linkParentDir = tempDir;
              if (kind === "claude") {
                const pluginDir = path.join(tempDir, ".claude-plugin");
                yield* fs.makeDirectory(pluginDir, { recursive: true });
                yield* fs.writeFileString(
                  path.join(pluginDir, "plugin.json"),
                  CLAUDE_PLUGIN_MANIFEST,
                );
                linkParentDir = path.join(tempDir, "skills");
                yield* fs.makeDirectory(linkParentDir, { recursive: true });
              }
              const canonicalLinkParent =
                kind === "claude" ? path.join(projectionDir, "skills") : projectionDir;
              for (const entry of resolvedEntries) {
                const linkPath = path.join(linkParentDir, entry.declaredName);
                yield* fs.symlink(
                  yield* linkTargetFor(canonicalLinkParent, entry.targetDir),
                  linkPath,
                );
              }
              yield* fs
                .rename(tempDir, projectionDir)
                .pipe(
                  Effect.catch((cause) =>
                    fs
                      .exists(readyMarker)
                      .pipe(
                        Effect.flatMap((exists) => (exists ? Effect.void : Effect.fail(cause))),
                      ),
                  ),
                );
            }).pipe(
              Effect.ensuring(
                fs.remove(tempDir, { recursive: true, force: true }).pipe(Effect.ignore),
              ),
            );
          });
          yield* materialize.pipe(
            Effect.onError(() =>
              Clock.currentTimeMillis.pipe(
                Effect.map((nowMs) => decrementLeases(projectionKey, versionKeys, nowMs)),
              ),
            ),
          );
          return {
            projectionKey,
            directory: projectionDir,
            manifestHash,
            versionKeys,
          } satisfies ProjectionLease;
        }),
      ),
      (lease) =>
        lock.withPermits(1)(
          Clock.currentTimeMillis.pipe(
            Effect.map((nowMs) => decrementLeases(lease.projectionKey, lease.versionKeys, nowMs)),
          ),
        ),
    );
  });

  const leaseClaudePluginProjection = Effect.fn(
    "SkillProjectionRegistry.leaseClaudePluginProjection",
  )(
    function* (skills: ReadonlyArray<SkillProjectionEntry>) {
      return yield* leaseDirectoryProjection("claude", skills);
    },
    Effect.mapError(mapProjectionError("leaseClaudePluginProjection")),
  );

  const leasePiProjection = Effect.fn("SkillProjectionRegistry.leasePiProjection")(
    function* (skills: ReadonlyArray<SkillProjectionEntry>) {
      return yield* leaseDirectoryProjection("pi", skills);
    },
    Effect.mapError(mapProjectionError("leasePiProjection")),
  );

  const leaseCodexVersionRoots = Effect.fn("SkillProjectionRegistry.leaseCodexVersionRoots")(
    function* (entries: ReadonlyArray<SkillVersionRootEntry>) {
      return yield* Effect.acquireRelease(
        lock.withPermits(1)(
          Effect.gen(function* () {
            const rootSet = new Set<string>();
            const versionKeys = new Set<string>();
            for (const entry of entries) {
              const resolved = yield* resolveVersionDir(entry);
              rootSet.add(resolved);
              versionKeys.add(formatSkillVersionKey(entry.skillId, entry.digest));
            }
            const roots = Array.from(rootSet).sort(compareStrings);
            incrementLeases(null, versionKeys);
            return { roots, versionKeys } satisfies CodexVersionRootsLease;
          }),
        ),
        (lease) =>
          lock.withPermits(1)(
            Clock.currentTimeMillis.pipe(
              Effect.map((nowMs) => decrementLeases(null, lease.versionKeys, nowMs)),
            ),
          ),
      );
    },
    Effect.mapError(mapProjectionError("leaseCodexVersionRoots")),
  );

  const activeLeasedVersions = lock.withPermits(1)(
    Effect.sync((): ReadonlySet<string> => new Set(versionRefCounts.keys())),
  );

  const activeLeasedProjections = lock.withPermits(1)(
    Effect.sync((): ReadonlySet<string> => new Set(projectionRefCounts.keys())),
  );

  const releasedProjections = lock.withPermits(1)(
    Effect.sync((): ReadonlyMap<string, number> => new Map(projectionReleasedAt)),
  );

  const getProjectionReleasedAt = Effect.fn("SkillProjectionRegistry.getProjectionReleasedAt")(
    function* (projectionKey: string) {
      return yield* lock.withPermits(1)(
        Effect.sync(() => projectionReleasedAt.get(projectionKey) ?? null),
      );
    },
  );

  const leaseSnapshot = lock.withPermits(1)(
    Effect.sync((): SkillProjectionLeaseSnapshot => ({
      activeVersions: new Set(versionRefCounts.keys()),
      activeProjections: new Set(projectionRefCounts.keys()),
      projectionReleasedAt: new Map(projectionReleasedAt),
    })),
  );

  const pruneProjectionIfUnleased = Effect.fn("SkillProjectionRegistry.pruneProjectionIfUnleased")(
    function* <A, E, R>(
      projectionKey: string,
      nowMs: number,
      graceMs: number,
      remove: Effect.Effect<A, E, R>,
      options?: { readonly fallbackReleasedAtMs?: number | undefined },
    ): Effect.fn.Return<boolean, E, R> {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const refCount = projectionRefCounts.get(projectionKey) ?? 0;
          const releasedAt =
            projectionReleasedAt.get(projectionKey) ?? options?.fallbackReleasedAtMs;
          if (refCount > 0 || releasedAt === undefined || nowMs - releasedAt < graceMs) {
            return false;
          }
          const result = yield* remove;
          const removed = result !== false;
          if (removed) {
            projectionReleasedAt.delete(projectionKey);
          }
          return removed;
        }),
      );
    },
  );

  const pruneVersionIfUnleased = Effect.fn("SkillProjectionRegistry.pruneVersionIfUnleased")(
    function* <A, E, R>(
      versionKey: string,
      remove: Effect.Effect<A, E, R>,
    ): Effect.fn.Return<boolean, E, R> {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          if ((versionRefCounts.get(versionKey) ?? 0) > 0) {
            return false;
          }
          const result = yield* remove;
          return result !== false;
        }),
      );
    },
  );

  return SkillProjectionRegistry.of({
    leaseClaudePluginProjection,
    leasePiProjection,
    leaseCodexVersionRoots,
    filterHealthyEntries,
    activeLeasedVersions,
    activeLeasedProjections,
    releasedProjections,
    getProjectionReleasedAt,
    leaseSnapshot,
    pruneProjectionIfUnleased,
    pruneVersionIfUnleased,
  });
});

export const layer = Layer.effect(SkillProjectionRegistry, make);
