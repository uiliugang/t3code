import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SkillId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as SkillProjectionRegistry from "./SkillProjectionRegistry.ts";

const makeTestLayer = (baseDir: string) =>
  SkillProjectionRegistry.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provide(NodeCrypto.layer),
  );

const writeVersion = Effect.fn("writeVersion")(function* (
  stateDir: string,
  skillId: string,
  digest: string,
  declaredName: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const versionDir = path.join(stateDir, "skills", "versions", skillId, digest);
  yield* fs.makeDirectory(versionDir, { recursive: true });
  yield* fs.writeFileString(
    path.join(versionDir, "SKILL.md"),
    `---\nname: ${declaredName}\ndescription: Skill ${declaredName}\n---\nBody\n`,
  );
  return versionDir;
});

describe("SkillProjectionRegistry", () => {
  it.effect(
    "creates reusable immutable Claude plugin projections with t3 plugin.json and version symlinks",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-proj-" });

        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const versionDir = yield* writeVersion(stateDir, "skill-alpha", "digest-1", "alpha");
          const registry = yield* SkillProjectionRegistry.SkillProjectionRegistry;
          const scopeA = yield* Scope.make();
          const scopeB = yield* Scope.make();

          const leaseA = yield* registry
            .leaseClaudePluginProjection([
              {
                skillId: SkillId.make("skill-alpha"),
                digest: "digest-1",
                declaredName: "alpha",
              },
            ])
            .pipe(Scope.provide(scopeA));
          const leaseB = yield* registry
            .leaseClaudePluginProjection([
              {
                skillId: SkillId.make("skill-alpha"),
                digest: "digest-1",
                declaredName: "alpha",
              },
            ])
            .pipe(Scope.provide(scopeB));

          // Identical manifests deterministically reuse the same projection directory.
          expect(leaseA.projectionKey).toBe(leaseB.projectionKey);
          expect(leaseA.directory).toBe(leaseB.directory);
          expect(leaseA.projectionKey).toMatch(/^claude-[a-f0-9]+$/);

          const pluginJson = JSON.parse(
            yield* fs.readFileString(path.join(leaseA.directory, ".claude-plugin", "plugin.json")),
          );
          expect(pluginJson).toEqual({ name: "t3", version: "1.0.0" });

          const skillLink = path.join(leaseA.directory, "skills", "alpha");
          expect((yield* fs.lstat(skillLink)).type).toBe("SymbolicLink");
          expect(yield* fs.readLink(skillLink)).toBe("../../../versions/skill-alpha/digest-1");
          expect(yield* fs.realPath(skillLink)).toBe(yield* fs.realPath(versionDir));

          const versionKey = SkillProjectionRegistry.formatSkillVersionKey(
            "skill-alpha",
            "digest-1",
          );
          expect((yield* registry.activeLeasedProjections).has(leaseA.projectionKey)).toBe(true);
          expect((yield* registry.activeLeasedVersions).has(versionKey)).toBe(true);

          // Closing one of two concurrent scopes keeps the lease active.
          yield* Scope.close(scopeA, Exit.void);
          expect((yield* registry.activeLeasedProjections).has(leaseA.projectionKey)).toBe(true);
          expect((yield* registry.activeLeasedVersions).has(versionKey)).toBe(true);
          expect(yield* registry.getProjectionReleasedAt(leaseA.projectionKey)).toBeNull();

          // Closing the last scope releases the lease and stamps the idle release time.
          yield* TestClock.adjust("5 minutes");
          yield* Scope.close(scopeB, Exit.void);
          expect((yield* registry.activeLeasedProjections).has(leaseA.projectionKey)).toBe(false);
          expect((yield* registry.activeLeasedVersions).has(versionKey)).toBe(false);
          expect(yield* registry.getProjectionReleasedAt(leaseA.projectionKey)).toBe(
            1_700_000_000_000 + 5 * 60 * 1000,
          );
        }).pipe(Effect.provide(makeTestLayer(baseDir)));
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("creates Pi projections with direct skill symlinks under projections/pi-<hash>", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-pi-proj-" });

      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const versionDir = yield* writeVersion(stateDir, "skill-beta", "digest-2", "beta");
        const registry = yield* SkillProjectionRegistry.SkillProjectionRegistry;
        const scope = yield* Scope.make();
        const lease = yield* registry
          .leasePiProjection([
            {
              skillId: SkillId.make("skill-beta"),
              digest: "digest-2",
              declaredName: "beta",
            },
          ])
          .pipe(Scope.provide(scope));

        expect(lease.projectionKey).toMatch(/^pi-[a-f0-9]+$/);
        const link = path.join(lease.directory, "beta");
        expect((yield* fs.lstat(link)).type).toBe("SymbolicLink");
        expect(yield* fs.readLink(link)).toBe("../../versions/skill-beta/digest-2");
        expect(yield* fs.realPath(link)).toBe(yield* fs.realPath(versionDir));
        expect((yield* registry.activeLeasedProjections).has(lease.projectionKey)).toBe(true);

        yield* Scope.close(scope, Exit.void);
        expect((yield* registry.activeLeasedProjections).has(lease.projectionKey)).toBe(false);
      }).pipe(Effect.provide(makeTestLayer(baseDir)));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "leases Codex version roots directly without creating any projections/codex-* directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-codex-roots-" });

        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const dirA = yield* writeVersion(stateDir, "skill-a", "digest-a", "alpha");
          const dirB = yield* writeVersion(stateDir, "skill-b", "digest-b", "beta");
          const registry = yield* SkillProjectionRegistry.SkillProjectionRegistry;
          const scope = yield* Scope.make();
          const lease = yield* registry
            .leaseCodexVersionRoots([
              { skillId: SkillId.make("skill-b"), digest: "digest-b" },
              { skillId: SkillId.make("skill-a"), digest: "digest-a" },
            ])
            .pipe(Scope.provide(scope));

          expect(lease.roots).toEqual(
            [yield* fs.realPath(dirA), yield* fs.realPath(dirB)].toSorted(),
          );
          const projectionsDir = path.join(stateDir, "skills", "projections");
          const entries = yield* fs
            .readDirectory(projectionsDir)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
          expect(entries.some((entry) => entry.startsWith("codex-"))).toBe(false);

          const keyA = SkillProjectionRegistry.formatSkillVersionKey("skill-a", "digest-a");
          const keyB = SkillProjectionRegistry.formatSkillVersionKey("skill-b", "digest-b");
          expect((yield* registry.activeLeasedVersions).has(keyA)).toBe(true);
          expect((yield* registry.activeLeasedVersions).has(keyB)).toBe(true);

          yield* Scope.close(scope, Exit.void);
          expect((yield* registry.activeLeasedVersions).size).toBe(0);
        }).pipe(Effect.provide(makeTestLayer(baseDir)));
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "rejects unsafe declaredName segments and case-insensitive name collisions before creating projections",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-proj-validate-" });

        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          yield* writeVersion(stateDir, "skill-1", "digest-1", "Review");
          yield* writeVersion(stateDir, "skill-2", "digest-2", "review");
          const registry = yield* SkillProjectionRegistry.SkillProjectionRegistry;

          for (const badName of ["../escape", ".hidden", "nested/name", ""]) {
            const result = yield* registry
              .leaseClaudePluginProjection([
                { skillId: SkillId.make("skill-1"), digest: "digest-1", declaredName: badName },
              ])
              .pipe(Effect.scoped, Effect.result);
            expect(result._tag).toBe("Failure");
            if (result._tag === "Failure") {
              expect(result.failure.reason).toBe("invalid-package");
            }
          }

          const collision = yield* registry
            .leasePiProjection([
              { skillId: SkillId.make("skill-1"), digest: "digest-1", declaredName: "Review" },
              { skillId: SkillId.make("skill-2"), digest: "digest-2", declaredName: "review" },
            ])
            .pipe(Effect.scoped, Effect.result);
          expect(collision._tag).toBe("Failure");
          if (collision._tag === "Failure") {
            expect(collision.failure.reason).toBe("conflict");
          }
          expect((yield* registry.activeLeasedProjections).size).toBe(0);
          expect((yield* registry.activeLeasedVersions).size).toBe(0);
        }).pipe(Effect.provide(makeTestLayer(baseDir)));
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "serializes concurrent first-time materialization of the same projection directory cleanly",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-proj-race-" });

        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          yield* writeVersion(stateDir, "skill-race", "digest-race", "race-skill");
          const registry = yield* SkillProjectionRegistry.SkillProjectionRegistry;
          const scopes = yield* Effect.all([
            Scope.make(),
            Scope.make(),
            Scope.make(),
            Scope.make(),
          ]);

          const leases = yield* Effect.all(
            scopes.map((scope) =>
              registry
                .leaseClaudePluginProjection([
                  {
                    skillId: SkillId.make("skill-race"),
                    digest: "digest-race",
                    declaredName: "race-skill",
                  },
                ])
                .pipe(Scope.provide(scope)),
            ),
            { concurrency: "unbounded" },
          );

          const firstKey = leases[0]!.projectionKey;
          expect(leases.every((lease) => lease.projectionKey === firstKey)).toBe(true);
          expect(leases.every((lease) => lease.directory === leases[0]!.directory)).toBe(true);
          expect((yield* registry.activeLeasedProjections).has(firstKey)).toBe(true);

          const projectionsDir = path.join(stateDir, "skills", "projections");
          const entries = yield* fs.readDirectory(projectionsDir);
          expect(entries).toEqual([firstKey]);

          for (const scope of scopes.slice(0, -1)) {
            yield* Scope.close(scope, Exit.void);
            expect((yield* registry.activeLeasedProjections).has(firstKey)).toBe(true);
          }
          yield* Scope.close(scopes.at(-1)!, Exit.void);
          expect((yield* registry.activeLeasedProjections).has(firstKey)).toBe(false);
        }).pipe(Effect.provide(makeTestLayer(baseDir)));
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "atomically refuses pruning while leased or within grace period and prunes once expired",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-proj-prune-" });

        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const versionDir = yield* writeVersion(stateDir, "skill-prune", "digest-p1", "prune-me");
          const registry = yield* SkillProjectionRegistry.SkillProjectionRegistry;
          const versionKey = SkillProjectionRegistry.formatSkillVersionKey(
            "skill-prune",
            "digest-p1",
          );
          const scope = yield* Scope.make();
          const lease = yield* registry
            .leasePiProjection([
              {
                skillId: SkillId.make("skill-prune"),
                digest: "digest-p1",
                declaredName: "prune-me",
              },
            ])
            .pipe(Scope.provide(scope));

          const graceMs = 60 * 60 * 1000;
          let versionRemoveCalls = 0;
          let projectionRemoveCalls = 0;
          const removeVersion = Effect.sync(() => {
            versionRemoveCalls += 1;
          }).pipe(Effect.andThen(fs.remove(versionDir, { recursive: true, force: true })));
          const removeProjection = Effect.sync(() => {
            projectionRemoveCalls += 1;
          }).pipe(Effect.andThen(fs.remove(lease.directory, { recursive: true, force: true })));

          // While lease is active, both prune methods must refuse without invoking remove.
          expect(yield* registry.pruneVersionIfUnleased(versionKey, removeVersion)).toBe(false);
          expect(
            yield* registry.pruneProjectionIfUnleased(
              lease.projectionKey,
              1_700_000_000_000 + graceMs * 2,
              graceMs,
              removeProjection,
            ),
          ).toBe(false);
          expect(versionRemoveCalls).toBe(0);
          expect(projectionRemoveCalls).toBe(0);
          expect(yield* fs.exists(versionDir)).toBe(true);
          expect(yield* fs.exists(lease.directory)).toBe(true);

          // Close the lease: version can prune immediately, projection must still wait for grace period.
          yield* Scope.close(scope, Exit.void);
          expect(
            yield* registry.pruneProjectionIfUnleased(
              lease.projectionKey,
              1_700_000_000_000 + graceMs - 1,
              graceMs,
              removeProjection,
            ),
          ).toBe(false);
          expect(projectionRemoveCalls).toBe(0);
          expect(yield* fs.exists(lease.directory)).toBe(true);

          // Once grace period elapses, projection prunes and clears its released timestamp.
          expect(
            yield* registry.pruneProjectionIfUnleased(
              lease.projectionKey,
              1_700_000_000_000 + graceMs,
              graceMs,
              removeProjection,
            ),
          ).toBe(true);
          expect(projectionRemoveCalls).toBe(1);
          expect(yield* fs.exists(lease.directory)).toBe(false);
          expect(yield* registry.getProjectionReleasedAt(lease.projectionKey)).toBeNull();

          // Version directory prunes cleanly once unleased.
          expect(yield* registry.pruneVersionIfUnleased(versionKey, removeVersion)).toBe(true);
          expect(versionRemoveCalls).toBe(1);
          expect(yield* fs.exists(versionDir)).toBe(false);
        }).pipe(Effect.provide(makeTestLayer(baseDir)));
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
