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
});
