import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  IsoDateTime,
  SkillId,
  type ManagedSkill,
  type SkillDefinition,
  type SkillInstallation,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as SkillProjectionRegistry from "./SkillProjectionRegistry.ts";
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

it.effect("prunes unreferenced versions, orphan version directories, and baselines", () =>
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

    // alpha keeps d0-d3 and the last five (d5-d9); beta keeps b3-b7; orphan versions/gamma/x0 is swept.
    expect(result.removedVersions).toBe(2 + 3 + 3 + 1);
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
    expect(yield* fs.exists(path.join(root, "versions/gamma"))).toBe(false);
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

const envA = EnvironmentId.make("env-a");

const syncDefinition = (
  id: string,
  digest: string,
  deletedAt: IsoDateTime | null = null,
): SkillDefinition => {
  const clock = { physicalMs: 1_700_000_000_000, logical: 0, environmentId: envA };
  return {
    id: SkillId.make(id),
    createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    createdByEnvironmentId: envA,
    meta: {
      value: {
        name: id,
        description: id,
        source: { kind: "local", sourceId: "local", locator: "/tmp/src", requestedSkill: "" },
        policy: "manual",
      },
      clock,
    },
    desiredRelease: {
      value: { digest, changeKind: "manual", updatedByEnvironmentId: envA },
      clock,
    },
    propagation: { value: { mode: "local-only", originEnvironmentId: envA }, clock },
    scope: { value: { environments: { mode: "all" }, tags: { mode: "all" } }, clock },
    deleted: { value: deletedAt, clock },
  };
};

const syncInstallation = (
  id: string,
  overrides: Partial<SkillInstallation> = {},
): SkillInstallation => ({
  skillId: SkillId.make(id),
  environmentId: envA,
  installedDigest: null,
  actualDigest: null,
  availableUpstreamDigest: null,
  status: "installed",
  failureReason: null,
  failureDetail: null,
  localVersions: [],
  cliExports: [],
  lastSyncedAt: null,
  ...overrides,
});

it.effect(
  "protects desiredRelease, installation digests, last N localVersions, active leases, and projection grace periods",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-gc-leases-" });
      const now = 2_000_000_000_000;
      yield* TestClock.setTime(now);

      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const root = path.join(stateDir, "skills");
        const writeVersion = (skillId: string, digest: string) =>
          Effect.gen(function* () {
            const dir = path.join(root, "versions", skillId, digest);
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(
              path.join(dir, "SKILL.md"),
              `---\nname: ${skillId}\ndescription: ${skillId}\n---\n`,
            );
          });

        for (const digest of [
          "d-desired",
          "d-installed",
          "d-actual",
          "d-leased",
          "d-old-0",
          "d-old-1",
          "d-keep-1",
          "d-keep-2",
          "d-keep-3",
          "d-keep-4",
          "d-keep-5",
        ]) {
          yield* writeVersion("sync-alpha", digest);
        }
        yield* writeVersion("deleted-skill", "d-del-leased");
        yield* writeVersion("deleted-skill", "d-del-stale");

        const registry = yield* SkillProjectionRegistry.SkillProjectionRegistry;
        const gc = yield* makeSkillStorageGc;

        const scopeActive = yield* Scope.make();
        const activeProj = yield* registry
          .leaseClaudePluginProjection([
            { skillId: SkillId.make("sync-alpha"), digest: "d-leased", declaredName: "sync-alpha" },
          ])
          .pipe(Scope.provide(scopeActive));

        const scopeDeletedLease = yield* Scope.make();
        yield* registry
          .leaseCodexVersionRoots([
            { skillId: SkillId.make("deleted-skill"), digest: "d-del-leased" },
          ])
          .pipe(Scope.provide(scopeDeletedLease));

        const scopeReleased = yield* Scope.make();
        const releasedProj = yield* registry
          .leasePiProjection([
            {
              skillId: SkillId.make("sync-alpha"),
              digest: "d-desired",
              declaredName: "sync-alpha",
            },
          ])
          .pipe(Scope.provide(scopeReleased));
        yield* Scope.close(scopeReleased, Exit.void);

        const definitions = [
          syncDefinition("sync-alpha", "d-desired"),
          syncDefinition(
            "deleted-skill",
            "d-del-stale",
            IsoDateTime.make("2026-01-02T00:00:00.000Z"),
          ),
        ];
        const installations = [
          syncInstallation("sync-alpha", {
            installedDigest: "d-installed",
            actualDigest: "d-actual",
            localVersions: [
              "d-old-0",
              "d-old-1",
              "d-keep-1",
              "d-keep-2",
              "d-keep-3",
              "d-keep-4",
              "d-keep-5",
            ],
          }),
        ];

        const firstSnapshot = yield* registry.leaseSnapshot;
        const firstPass = yield* gc.collect({
          root,
          skills: [],
          definitions,
          installations,
          activeLeasedVersions: firstSnapshot.activeVersions,
          activeLeasedProjections: firstSnapshot.activeProjections,
          projectionReleasedAt: firstSnapshot.projectionReleasedAt,
          maxRetainedVersions: 5,
          projectionGracePeriodMs: 60 * 60 * 1000,
        });

        // Old unreferenced versions (d-old-0, d-old-1, d-del-stale) are pruned; everything protected stays.
        expect(firstPass.removedVersions).toBe(3);
        expect(firstPass.removedProjections).toBe(0);
        expect(yield* fs.exists(path.join(root, "versions/sync-alpha/d-desired"))).toBe(true);
        expect(yield* fs.exists(path.join(root, "versions/sync-alpha/d-installed"))).toBe(true);
        expect(yield* fs.exists(path.join(root, "versions/sync-alpha/d-actual"))).toBe(true);
        expect(yield* fs.exists(path.join(root, "versions/sync-alpha/d-leased"))).toBe(true);
        expect(yield* fs.exists(path.join(root, "versions/sync-alpha/d-old-0"))).toBe(false);
        expect(yield* fs.exists(path.join(root, "versions/sync-alpha/d-old-1"))).toBe(false);
        expect(yield* fs.exists(path.join(root, "versions/sync-alpha/d-keep-1"))).toBe(true);
        expect(yield* fs.exists(path.join(root, "versions/deleted-skill/d-del-leased"))).toBe(true);
        expect(yield* fs.exists(path.join(root, "versions/deleted-skill/d-del-stale"))).toBe(false);
        // Active projection and within-grace-period released projection must both remain.
        expect(yield* fs.exists(activeProj.directory)).toBe(true);
        expect(yield* fs.exists(releasedProj.directory)).toBe(true);

        // Advance past grace period: released projection is pruned while active projection stays.
        yield* TestClock.adjust("61 minutes");
        const secondSnapshot = yield* registry.leaseSnapshot;
        const secondPass = yield* gc.collect({
          root,
          skills: [],
          definitions,
          installations,
          activeLeasedVersions: secondSnapshot.activeVersions,
          activeLeasedProjections: secondSnapshot.activeProjections,
          projectionReleasedAt: secondSnapshot.projectionReleasedAt,
          maxRetainedVersions: 5,
          projectionGracePeriodMs: 60 * 60 * 1000,
        });
        expect(secondPass.removedProjections).toBe(1);
        expect(yield* fs.exists(releasedProj.directory)).toBe(false);
        expect(yield* fs.exists(activeProj.directory)).toBe(true);
        expect(yield* fs.exists(path.join(root, "versions/sync-alpha/d-leased"))).toBe(true);
        expect(yield* fs.exists(path.join(root, "versions/deleted-skill/d-del-leased"))).toBe(true);

        // Release remaining leases and advance past grace period: both versions and projection prune.
        yield* Scope.close(scopeActive, Exit.void);
        yield* Scope.close(scopeDeletedLease, Exit.void);
        yield* TestClock.adjust("61 minutes");
        const thirdSnapshot = yield* registry.leaseSnapshot;
        const thirdPass = yield* gc.collect({
          root,
          skills: [],
          definitions,
          installations,
          activeLeasedVersions: thirdSnapshot.activeVersions,
          activeLeasedProjections: thirdSnapshot.activeProjections,
          projectionReleasedAt: thirdSnapshot.projectionReleasedAt,
          maxRetainedVersions: 5,
          projectionGracePeriodMs: 60 * 60 * 1000,
        });
        expect(thirdPass.removedProjections).toBe(1);
        expect(thirdPass.removedVersions).toBe(2);
        expect(yield* fs.exists(activeProj.directory)).toBe(false);
        expect(yield* fs.exists(path.join(root, "versions/sync-alpha/d-leased"))).toBe(false);
        expect(yield* fs.exists(path.join(root, "versions/deleted-skill/d-del-leased"))).toBe(
          false,
        );
      }).pipe(
        Effect.provide(
          SkillProjectionRegistry.layer.pipe(
            Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "defers revoked version cleanup while leased and removes the revoked directory once unleased",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-gc-revoked-" });

      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const root = path.join(stateDir, "skills");
        const writeVersion = (skillId: string, digest: string) =>
          Effect.gen(function* () {
            const dir = path.join(root, "versions", skillId, digest);
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(
              path.join(dir, "SKILL.md"),
              `---\nname: ${skillId}\ndescription: ${skillId}\n---\n`,
            );
          });

        const revokedId = SkillId.make("revoked-skill");
        const orphanId = SkillId.make("orphan-unknown");
        yield* writeVersion(revokedId, "d-leased");
        yield* writeVersion(revokedId, "d-unleased");
        yield* writeVersion("protected-lib", "d-keep");
        yield* writeVersion(orphanId, "d-orphan-leased");
        yield* writeVersion(orphanId, "d-orphan-stale");

        const registry = yield* SkillProjectionRegistry.SkillProjectionRegistry;
        const gc = yield* makeSkillStorageGc;
        const scope = yield* Scope.make();
        yield* registry
          .leaseCodexVersionRoots([
            { skillId: revokedId, digest: "d-leased" },
            { skillId: orphanId, digest: "d-orphan-leased" },
          ])
          .pipe(Scope.provide(scope));

        const definitions = [syncDefinition("protected-lib", "d-keep")];
        const firstPass = yield* gc.collect({
          root,
          skills: [],
          definitions,
          revokedCleanupSkillIds: [revokedId],
        });
        expect(firstPass.removedVersions).toBe(2);
        expect(firstPass.cleanedRevokedSkillIds).toEqual([]);
        expect(yield* fs.exists(path.join(root, "versions", revokedId, "d-unleased"))).toBe(false);
        expect(yield* fs.exists(path.join(root, "versions", revokedId, "d-leased"))).toBe(true);
        expect(yield* fs.exists(path.join(root, "versions", orphanId, "d-orphan-stale"))).toBe(
          false,
        );
        expect(yield* fs.exists(path.join(root, "versions", orphanId, "d-orphan-leased"))).toBe(
          true,
        );
        expect(yield* fs.exists(path.join(root, "versions/protected-lib/d-keep"))).toBe(true);

        yield* Scope.close(scope, Exit.void);
        const secondPass = yield* gc.collect({
          root,
          skills: [],
          definitions,
          revokedCleanupSkillIds: [revokedId],
        });
        expect(secondPass.removedVersions).toBe(2);
        expect(secondPass.cleanedRevokedSkillIds).toEqual([revokedId]);
        expect(yield* fs.exists(path.join(root, "versions", revokedId))).toBe(false);
        expect(yield* fs.exists(path.join(root, "versions", orphanId))).toBe(false);
        expect(yield* fs.exists(path.join(root, "versions/protected-lib/d-keep"))).toBe(true);
      }).pipe(
        Effect.provide(
          SkillProjectionRegistry.layer.pipe(
            Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
