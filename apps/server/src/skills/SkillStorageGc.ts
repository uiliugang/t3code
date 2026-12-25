import type {
  ManagedSkill,
  SkillDefinition,
  SkillDigest,
  SkillId,
  SkillInstallation,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SkillProjectionRegistry from "./SkillProjectionRegistry.ts";
import * as SkillSyncStore from "./SkillSyncStore.ts";

const DEFAULT_MAX_RETAINED_VERSIONS = 5;
const DEFAULT_STALE_STAGING_MAX_AGE_MS = 60 * 60 * 1000;
const DEFAULT_PROJECTION_GRACE_PERIOD_MS = 60 * 60 * 1000;

export interface SkillStorageGcInput {
  readonly root: string;
  readonly skills: ReadonlyArray<ManagedSkill>;
  readonly definitions?: ReadonlyArray<SkillDefinition> | undefined;
  readonly installations?: ReadonlyArray<SkillInstallation> | undefined;
  readonly revokedCleanupSkillIds?: ReadonlyArray<SkillId> | undefined;
  readonly activeLeasedVersions?: ReadonlySet<string> | undefined;
  readonly activeLeasedProjections?: ReadonlySet<string> | undefined;
  readonly projectionReleasedAt?: ReadonlyMap<string, number> | undefined;
  readonly maxRetainedVersions?: number | undefined;
  readonly staleStagingMaxAgeMs?: number | undefined;
  readonly projectionGracePeriodMs?: number | undefined;
}

export interface SkillStorageGcResult {
  readonly removedWorking: number;
  readonly removedVersions: number;
  readonly removedStaging: number;
  readonly removedProjections: number;
  readonly trimmedVersions: ReadonlyMap<string, ManagedSkill["versions"]>;
  readonly trimmedInstallationVersions: ReadonlyMap<SkillId, ReadonlyArray<SkillDigest>>;
  readonly cleanedRevokedSkillIds: ReadonlyArray<SkillId>;
}

export const makeSkillStorageGc = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectionRegistry = yield* Effect.serviceOption(
    SkillProjectionRegistry.SkillProjectionRegistry,
  );

  // Filesystem traversal helpers share the enclosing SkillStorageGc.collect span.
  const list = Effect.fnUntraced(function* (directory: string) {
    return yield* fs
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  });

  const removeTree = Effect.fnUntraced(function* (target: string) {
    return yield* fs.remove(target, { recursive: true, force: true }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  });

  const addProtectedDigest = (
    map: Map<string, Set<string>>,
    skillId: string,
    digest: string | null | undefined,
  ) => {
    if (!digest) return;
    let set = map.get(skillId);
    if (set === undefined) {
      set = new Set<string>();
      map.set(skillId, set);
    }
    set.add(digest);
  };

  const addLeasedVersions = (map: Map<string, Set<string>>, leased: ReadonlySet<string>) => {
    for (const key of leased) {
      const separator = key.indexOf("/");
      if (separator <= 0 || separator === key.length - 1) continue;
      addProtectedDigest(map, key.slice(0, separator), key.slice(separator + 1));
    }
  };

  const collect = Effect.fn("SkillStorageGc.collect")(function* (input: SkillStorageGcInput) {
    const maxRetainedVersions = Math.max(
      0,
      input.maxRetainedVersions ?? DEFAULT_MAX_RETAINED_VERSIONS,
    );
    const staleStagingMaxAgeMs = Math.max(
      0,
      input.staleStagingMaxAgeMs ?? DEFAULT_STALE_STAGING_MAX_AGE_MS,
    );
    const projectionGracePeriodMs = Math.max(
      0,
      input.projectionGracePeriodMs ?? DEFAULT_PROJECTION_GRACE_PERIOD_MS,
    );

    const liveLeaseSnapshot = Option.isSome(projectionRegistry)
      ? yield* projectionRegistry.value.leaseSnapshot
      : undefined;

    const activeProjections = new Set<string>([
      ...(input.activeLeasedProjections ?? []),
      ...(liveLeaseSnapshot?.activeProjections ?? []),
    ]);
    const activeVersions = new Set<string>([
      ...(input.activeLeasedVersions ?? []),
      ...(liveLeaseSnapshot?.activeVersions ?? []),
    ]);
    const releasedProjections = new Map<string, number>(
      liveLeaseSnapshot?.projectionReleasedAt ?? [],
    );
    for (const [key, releasedAt] of input.projectionReleasedAt ?? []) {
      const existing = releasedProjections.get(key);
      releasedProjections.set(
        key,
        existing === undefined ? releasedAt : Math.max(existing, releasedAt),
      );
    }

    const knownLegacy = new Map(input.skills.map((skill) => [skill.id, skill]));
    const managedSkillIds = new Set<string>(knownLegacy.keys());
    const protectedSkillIds = new Set<string>();
    const revokedCleanupSet = new Set<SkillId>(input.revokedCleanupSkillIds ?? []);
    for (const skillId of revokedCleanupSet) {
      managedSkillIds.add(skillId);
    }
    const protectedDigestsBySkill = new Map<string, Set<string>>();

    for (const skill of input.skills) {
      const normalizedSkillId = SkillSyncStore.legacySkillIdToSkillId(skill.id);
      protectedSkillIds.add(skill.id);
      protectedSkillIds.add(normalizedSkillId);
      managedSkillIds.add(normalizedSkillId);
      for (const idKey of new Set([skill.id, normalizedSkillId])) {
        addProtectedDigest(protectedDigestsBySkill, idKey, skill.activeDigest);
        addProtectedDigest(protectedDigestsBySkill, idKey, skill.availableDigest);
        addProtectedDigest(protectedDigestsBySkill, idKey, skill.pendingActivation?.digest);
        addProtectedDigest(protectedDigestsBySkill, idKey, skill.pendingUnmanage?.digest);
        const retained = maxRetainedVersions > 0 ? skill.versions.slice(-maxRetainedVersions) : [];
        for (const version of retained) {
          addProtectedDigest(protectedDigestsBySkill, idKey, version.digest);
        }
      }
    }

    for (const definition of input.definitions ?? []) {
      managedSkillIds.add(definition.id);
      if (definition.deleted.value === null) {
        protectedSkillIds.add(definition.id);
        addProtectedDigest(
          protectedDigestsBySkill,
          definition.id,
          definition.desiredRelease.value.digest,
        );
      }
    }

    for (const installation of input.installations ?? []) {
      managedSkillIds.add(installation.skillId);
      protectedSkillIds.add(installation.skillId);
      addProtectedDigest(
        protectedDigestsBySkill,
        installation.skillId,
        installation.installedDigest,
      );
      addProtectedDigest(protectedDigestsBySkill, installation.skillId, installation.actualDigest);
      for (const conflictDigest of installation.conflictDigests ?? []) {
        addProtectedDigest(protectedDigestsBySkill, installation.skillId, conflictDigest);
      }
      const retained =
        maxRetainedVersions > 0 ? installation.localVersions.slice(-maxRetainedVersions) : [];
      for (const digest of retained) {
        addProtectedDigest(protectedDigestsBySkill, installation.skillId, digest);
      }
    }

    addLeasedVersions(protectedDigestsBySkill, activeVersions);

    let removedWorking = 0;
    let removedVersions = 0;
    let removedStaging = 0;
    let removedProjections = 0;

    const workingRoot = path.join(input.root, "working");
    for (const skillId of yield* list(workingRoot)) {
      const skill = knownLegacy.get(skillId);
      const directory = path.join(workingRoot, skillId);
      if (!skill) {
        if (yield* removeTree(directory)) removedWorking += 1;
        continue;
      }
      const keep = new Set(
        [skill.workKey, skill.pendingActivation?.workKey].filter(
          (workKey): workKey is string => workKey !== undefined,
        ),
      );
      for (const workKey of yield* list(directory)) {
        if (keep.has(workKey)) continue;
        if (yield* removeTree(path.join(directory, workKey))) removedWorking += 1;
      }
    }

    const trimmedVersions = new Map<string, ManagedSkill["versions"]>();
    const trimmedInstallationVersions = new Map<SkillId, ReadonlyArray<SkillDigest>>();

    for (const skillId of managedSkillIds) {
      const referenced = protectedDigestsBySkill.get(skillId) ?? new Set<string>();
      for (const area of ["versions", "baselines"] as const) {
        const directory = path.join(input.root, area, skillId);
        for (const digest of yield* list(directory)) {
          if (referenced.has(digest)) continue;
          const target = path.join(directory, digest);
          const removed =
            area === "versions" && Option.isSome(projectionRegistry)
              ? yield* projectionRegistry.value.pruneVersionIfUnleased(
                  SkillProjectionRegistry.formatSkillVersionKey(skillId, digest),
                  removeTree(target),
                )
              : yield* removeTree(target);
          if (removed) removedVersions += 1;
        }
        if (
          area === "versions" &&
          !protectedSkillIds.has(skillId) &&
          !revokedCleanupSet.has(skillId as SkillId) &&
          (yield* list(directory)).length === 0
        ) {
          yield* removeTree(directory);
        }
      }
    }

    // Sweep top-level orphan directories under versions/ that belong to no active definition, installation, or catalog entry.
    const versionsRoot = path.join(input.root, "versions");
    for (const skillId of yield* list(versionsRoot)) {
      if (protectedSkillIds.has(skillId) || managedSkillIds.has(skillId)) continue;
      const skillDir = path.join(versionsRoot, skillId);
      const leasedForSkill = protectedDigestsBySkill.get(skillId);
      const entries = yield* list(skillDir);
      if (entries.length === 0) {
        if (yield* removeTree(skillDir)) removedVersions += 1;
        continue;
      }
      let keptAny = false;
      for (const digest of entries) {
        if (leasedForSkill?.has(digest)) {
          keptAny = true;
          continue;
        }
        const target = path.join(skillDir, digest);
        const removed = Option.isSome(projectionRegistry)
          ? yield* projectionRegistry.value.pruneVersionIfUnleased(
              SkillProjectionRegistry.formatSkillVersionKey(skillId, digest),
              removeTree(target),
            )
          : yield* removeTree(target);
        if (removed) removedVersions += 1;
        else keptAny = true;
      }
      if (!keptAny && (yield* list(skillDir)).length === 0) {
        yield* removeTree(skillDir);
      }
    }

    const cleanedRevokedSkillIds: Array<SkillId> = [];
    for (const skillId of revokedCleanupSet) {
      const versionsDir = path.join(input.root, "versions", skillId);
      const baselinesDir = path.join(input.root, "baselines", skillId);
      const remainingVersions = yield* list(versionsDir);
      const remainingBaselines = yield* list(baselinesDir);
      if (remainingVersions.length === 0) {
        yield* removeTree(versionsDir);
      }
      if (remainingBaselines.length === 0) {
        yield* removeTree(baselinesDir);
      }
      if (remainingVersions.length === 0 && remainingBaselines.length === 0) {
        cleanedRevokedSkillIds.push(skillId);
      }
    }

    for (const skill of input.skills) {
      const referenced = protectedDigestsBySkill.get(skill.id) ?? new Set<string>();
      const trimmed = skill.versions.filter((version) => referenced.has(version.digest));
      if (trimmed.length !== skill.versions.length) trimmedVersions.set(skill.id, trimmed);
    }

    for (const installation of input.installations ?? []) {
      const referenced = protectedDigestsBySkill.get(installation.skillId) ?? new Set<string>();
      const trimmed = installation.localVersions.filter((digest) => referenced.has(digest));
      if (trimmed.length !== installation.localVersions.length) {
        trimmedInstallationVersions.set(installation.skillId, trimmed);
      }
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const staleBefore = nowMs - staleStagingMaxAgeMs;
    for (const entry of yield* list(path.join(input.root, "staging"))) {
      const target = path.join(input.root, "staging", entry);
      const mtime = yield* fs.stat(target).pipe(
        Effect.map((info) => Option.getOrNull(info.mtime)),
        Effect.orElseSucceed(() => null),
      );
      if (mtime === null || mtime.getTime() >= staleBefore) continue;
      if (yield* removeTree(target)) removedStaging += 1;
    }

    const projectionsRoot = path.join(input.root, "projections");
    for (const entry of yield* list(projectionsRoot)) {
      const target = path.join(projectionsRoot, entry);
      if (entry.startsWith(".")) {
        const mtime = yield* fs.stat(target).pipe(
          Effect.map((info) => Option.getOrNull(info.mtime)),
          Effect.orElseSucceed(() => null),
        );
        if (mtime !== null && mtime.getTime() < staleBefore) {
          yield* removeTree(target);
        }
        continue;
      }
      if (activeProjections.has(entry)) continue;
      const releasedAt = releasedProjections.get(entry);
      const knownInRegistry = liveLeaseSnapshot?.projectionReleasedAt.has(entry) ?? false;
      let fallbackReleasedAtMs: number | undefined;
      if (releasedAt !== undefined) {
        if (nowMs - releasedAt < projectionGracePeriodMs) continue;
        if (!knownInRegistry) fallbackReleasedAtMs = releasedAt;
      } else {
        const mtime = yield* fs.stat(target).pipe(
          Effect.map((info) => Option.getOrNull(info.mtime)),
          Effect.orElseSucceed(() => null),
        );
        if (mtime === null || nowMs - mtime.getTime() < projectionGracePeriodMs) continue;
        fallbackReleasedAtMs = mtime.getTime();
      }
      const removed = Option.isSome(projectionRegistry)
        ? yield* projectionRegistry.value.pruneProjectionIfUnleased(
            entry,
            nowMs,
            projectionGracePeriodMs,
            removeTree(target),
            fallbackReleasedAtMs !== undefined ? { fallbackReleasedAtMs } : undefined,
          )
        : yield* removeTree(target);
      if (removed) removedProjections += 1;
    }

    return {
      removedWorking,
      removedVersions,
      removedStaging,
      removedProjections,
      trimmedVersions,
      trimmedInstallationVersions,
      cleanedRevokedSkillIds,
    } satisfies SkillStorageGcResult;
  });

  return { collect };
});

export type SkillStorageGc = Effect.Success<typeof makeSkillStorageGc>;
