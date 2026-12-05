import type { ManagedSkill } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const DEFAULT_MAX_RETAINED_VERSIONS = 5;
const DEFAULT_STALE_STAGING_MAX_AGE_MS = 60 * 60 * 1000;

export interface SkillStorageGcInput {
  readonly root: string;
  readonly skills: ReadonlyArray<ManagedSkill>;
  readonly maxRetainedVersions?: number;
  readonly staleStagingMaxAgeMs?: number;
}

export interface SkillStorageGcResult {
  readonly removedWorking: number;
  readonly removedVersions: number;
  readonly removedStaging: number;
  readonly trimmedVersions: ReadonlyMap<string, ManagedSkill["versions"]>;
}

export const makeSkillStorageGc = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const list = Effect.fn("SkillStorageGc.list")(function* (directory: string) {
    return yield* fs
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  });

  const removeTree = Effect.fn("SkillStorageGc.removeTree")(function* (target: string) {
    return yield* fs.remove(target, { recursive: true, force: true }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  });

  const referencedDigests = (skill: ManagedSkill, maxRetainedVersions: number) => {
    const digests = new Set<string>();
    if (skill.activeDigest) digests.add(skill.activeDigest);
    if (skill.availableDigest) digests.add(skill.availableDigest);
    if (skill.pendingActivation) digests.add(skill.pendingActivation.digest);
    if (skill.pendingUnmanage) digests.add(skill.pendingUnmanage.digest);
    const retained = maxRetainedVersions > 0 ? skill.versions.slice(-maxRetainedVersions) : [];
    for (const version of retained) digests.add(version.digest);
    return digests;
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
    const known = new Map(input.skills.map((skill) => [skill.id, skill]));
    let removedWorking = 0;
    let removedVersions = 0;
    let removedStaging = 0;

    const workingRoot = path.join(input.root, "working");
    for (const skillId of yield* list(workingRoot)) {
      const skill = known.get(skillId);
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
    for (const skill of input.skills) {
      const referenced = referencedDigests(skill, maxRetainedVersions);
      for (const area of ["versions", "baselines"] as const) {
        const directory = path.join(input.root, area, skill.id);
        for (const digest of yield* list(directory)) {
          if (referenced.has(digest)) continue;
          if (yield* removeTree(path.join(directory, digest))) removedVersions += 1;
        }
      }
      const trimmed = skill.versions.filter((version) => referenced.has(version.digest));
      if (trimmed.length !== skill.versions.length) trimmedVersions.set(skill.id, trimmed);
    }

    const staleBefore = (yield* Clock.currentTimeMillis) - staleStagingMaxAgeMs;
    for (const entry of yield* list(path.join(input.root, "staging"))) {
      const target = path.join(input.root, "staging", entry);
      const mtime = yield* fs.stat(target).pipe(
        Effect.map((info) => Option.getOrNull(info.mtime)),
        Effect.orElseSucceed(() => null),
      );
      if (mtime === null || mtime.getTime() >= staleBefore) continue;
      if (yield* removeTree(target)) removedStaging += 1;
    }

    return {
      removedWorking,
      removedVersions,
      removedStaging,
      trimmedVersions,
    } satisfies SkillStorageGcResult;
  });

  return { collect };
});

export type SkillStorageGc = Effect.Success<typeof makeSkillStorageGc>;
