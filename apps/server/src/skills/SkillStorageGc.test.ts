import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { ManagedSkill } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { makeSkillStorageGc } from "./SkillStorageGc.ts";

const skill = ({
  id,
  name,
  ...overrides
}: Partial<ManagedSkill> & Pick<ManagedSkill, "id" | "name">): ManagedSkill => ({
  id,
  name,
  description: "",
  sourceId: "local",
  sourceLabel: "Local",
  locator: "/tmp/source",
  requestedSkill: "",
  versions: [],
  activeDigest: null,
  availableDigest: null,
  bindings: [],
  policy: "manual",
  status: "ready",
  failure: null,
  checkedAt: null,
  ...overrides,
});

const version = (digest: string) => ({ digest, createdAt: "2026-01-01T00:00:00.000Z" });

it.effect("removes stale working directories and unmanaged skill directories", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-gc-" });
    const make = (relative: string) =>
      fs.makeDirectory(path.join(root, relative), { recursive: true });

    yield* make("working/alpha/w-current");
    yield* make("working/alpha/w-pending");
    yield* make("working/alpha/w-stale");
    yield* make("working/beta/w-ignored");
    yield* make("working/gamma/orphan");

    const gc = yield* makeSkillStorageGc;
    const result = yield* gc.collect({
      root,
      skills: [
        skill({
          id: "alpha",
          name: "alpha",
          workKey: "w-current",
          pendingActivation: { digest: "d0", workKey: "w-pending" },
        }),
        skill({ id: "beta", name: "beta" }),
      ],
    });

    expect(result.removedWorking).toBe(3);
    expect(yield* fs.exists(path.join(root, "working/alpha/w-current"))).toBe(true);
    expect(yield* fs.exists(path.join(root, "working/alpha/w-pending"))).toBe(true);
    expect(yield* fs.exists(path.join(root, "working/alpha/w-stale"))).toBe(false);
    expect(yield* fs.exists(path.join(root, "working/beta"))).toBe(true);
    expect(yield* fs.exists(path.join(root, "working/beta/w-ignored"))).toBe(false);
    expect(yield* fs.exists(path.join(root, "working/gamma"))).toBe(false);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("prunes unreferenced versions and baselines while preserving unmanaged storage", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-gc-" });
    const make = (relative: string) =>
      fs.makeDirectory(path.join(root, relative), { recursive: true });

    const alphaVersions = Array.from({ length: 10 }, (_, index) => version(`d${index}`));
    const betaVersions = Array.from({ length: 8 }, (_, index) => version(`b${index}`));
    for (const digest of [...alphaVersions, ...betaVersions].map((entry) => entry.digest)) {
      const versions = digest.startsWith("d") ? alphaVersions : betaVersions;
      const id = versions === alphaVersions ? "alpha" : "beta";
      yield* make(`versions/${id}/${digest}`);
      yield* make(`baselines/${id}/${digest}`);
    }
    yield* make("versions/gamma/x0");
    yield* make("baselines/gamma/x0");

    const gc = yield* makeSkillStorageGc;
    const result = yield* gc.collect({
      root,
      maxRetainedVersions: 5,
      skills: [
        skill({
          id: "alpha",
          name: "alpha",
          versions: alphaVersions,
          activeDigest: "d0",
          availableDigest: "d1",
          pendingUnmanage: { restore: true, digest: "d2" },
          pendingActivation: { digest: "d3", workKey: "w0" },
        }),
        skill({ id: "beta", name: "beta", versions: betaVersions }),
      ],
    });

    // alpha keeps d0-d3 and the last five (d5-d9); beta keeps b3-b7.
    expect(result.removedVersions).toBe(2 + 3 + 3);
    expect(result.trimmedVersions.get("alpha")?.map((entry) => entry.digest)).toEqual([
      "d0",
      "d1",
      "d2",
      "d3",
      "d5",
      "d6",
      "d7",
      "d8",
      "d9",
    ]);
    expect(result.trimmedVersions.get("beta")?.map((entry) => entry.digest)).toEqual([
      "b3",
      "b4",
      "b5",
      "b6",
      "b7",
    ]);

    expect(yield* fs.exists(path.join(root, "versions/alpha/d4"))).toBe(false);
    expect(yield* fs.exists(path.join(root, "versions/alpha/d5"))).toBe(true);
    expect(yield* fs.exists(path.join(root, "baselines/alpha/d4"))).toBe(false);
    expect(yield* fs.exists(path.join(root, "versions/beta/b2"))).toBe(false);
    expect(yield* fs.exists(path.join(root, "versions/beta/b3"))).toBe(true);
    // Unmanaged skills keep their library versions for later adoption.
    expect(yield* fs.exists(path.join(root, "versions/gamma/x0"))).toBe(true);
    expect(yield* fs.exists(path.join(root, "baselines/gamma/x0"))).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("removes only staging directories older than the stale age", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-gc-" });
    const now = 2_000_000_000_000;
    yield* TestClock.setTime(now);
    yield* fs.makeDirectory(path.join(root, "staging/old"), { recursive: true });
    yield* fs.makeDirectory(path.join(root, "staging/fresh"), { recursive: true });
    const twoHoursAgo = DateTime.toDateUtc(DateTime.makeUnsafe(now - 2 * 60 * 60 * 1000));
    const tenMinutesAgo = DateTime.toDateUtc(DateTime.makeUnsafe(now - 10 * 60 * 1000));
    yield* fs.utimes(path.join(root, "staging/old"), twoHoursAgo, twoHoursAgo);
    yield* fs.utimes(path.join(root, "staging/fresh"), tenMinutesAgo, tenMinutesAgo);

    const gc = yield* makeSkillStorageGc;
    const result = yield* gc.collect({ root, skills: [] });

    expect(result.removedStaging).toBe(1);
    expect(yield* fs.exists(path.join(root, "staging/old"))).toBe(false);
    expect(yield* fs.exists(path.join(root, "staging/fresh"))).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);
