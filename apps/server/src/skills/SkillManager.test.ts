import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  SkillCatalog,
  SkillId,
  SkillJob,
  SkillManagerError,
  SkillSnapshot,
  TagId,
  type ServerSettings,
  type SkillDefinition,
  type SkillEditAction,
  type SkillTarget,
} from "@t3tools/contracts";
import { skillSelection } from "@t3tools/shared/skillsUi";
import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as SkillManager from "./SkillManager.ts";
import * as SkillPackages from "./SkillPackages.ts";
import * as SkillHost from "./SkillHost.ts";
import * as SkillProjectionRegistry from "./SkillProjectionRegistry.ts";
import * as SkillSyncStore from "./SkillSyncStore.ts";
import * as Settings from "../serverSettings.ts";

const harness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-test-" });
  const source = `${directory}/source`;
  const target = `${directory}/agent/skills`;
  yield* fs.makeDirectory(source, { recursive: true });
  yield* fs.writeFileString(
    `${source}/SKILL.md`,
    "---\nname: review\ndescription: Review a change\n---\nReview it.\n",
  );
  yield* fs.writeFileString(`${source}/script.sh`, "first");
  const busy = yield* Ref.make(false);
  const targets = yield* Ref.make<ReadonlyArray<SkillTarget>>([
    { id: "fixture", label: "Fixture", directory: target },
  ]);
  const refreshed = yield* Ref.make<ReadonlyArray<SkillTarget>>([]);
  const reported = yield* Ref.make<ReadonlyArray<{ name: string; path: string; provider: string }>>(
    [],
  );
  const dependencies = yield* Layer.build(
    Layer.mergeAll(
      Settings.ServerSettingsService.layerTest({ meituanIntegrationEnabled: true }),
      SkillPackages.layer,
      SkillProjectionRegistry.layer,
      SkillSyncStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
      Layer.succeed(SkillHost.SkillHost, {
        targets: Ref.get(targets),
        discovered: Ref.get(reported),
        busy: Ref.get(busy),
        refresh: (bindings) => Ref.set(refreshed, bindings),
      }),
    ).pipe(Layer.provideMerge(ServerConfig.layerTest(directory, directory))),
  );
  const restartWithFileSystem = (fileSystem: FileSystem.FileSystem) =>
    Layer.build(
      SkillManager.layer.pipe(
        Layer.provide(
          Layer.succeedContext(Context.add(dependencies, FileSystem.FileSystem, fileSystem)),
        ),
      ),
    ).pipe(Effect.map((context) => Context.get(context, SkillManager.SkillManager)));
  const restart = restartWithFileSystem(fs);
  const manager = yield* restart;
  const sql = Context.get(dependencies, SqlClient.SqlClient);
  const install = manager
    .mutate({
      type: "install",
      sourceId: "local",
      locator: source,
      skill: "",
      targetIds: ["fixture"],
    })
    .pipe(Effect.andThen(manager.drain));
  return {
    fs,
    directory,
    source,
    target,
    targets,
    refreshed,
    manager,
    install,
    busy,
    reported,
    restart,
    restartWithFileSystem,
    packages: Context.get(dependencies, SkillPackages.SkillPackages),
    syncStore: Context.get(dependencies, SkillSyncStore.SkillSyncStore),
    projectionRegistry: Context.get(dependencies, SkillProjectionRegistry.SkillProjectionRegistry),
    stateDir: Context.get(dependencies, ServerConfig.ServerConfig).stateDir,
    sql,
  };
});
const encodeCatalog = Schema.encodeEffect(Schema.fromJsonString(SkillCatalog));
const decodeCatalog = Schema.decodeEffect(Schema.fromJsonString(SkillCatalog));
const encodeJob = Schema.encodeEffect(Schema.fromJsonString(SkillJob));
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(SkillSnapshot));
const decodeSnapshot = Schema.decodeEffect(Schema.fromJsonString(SkillSnapshot));

describe("SkillManager", () => {
  it.effect("changes selected usage locations without rewriting retired bindings", () =>
    Effect.gen(function* () {
      const { fs, directory, target, targets, refreshed, manager, install } = yield* harness;
      yield* install;
      const before = (yield* manager.snapshot).skills[0]!;
      const current = `${directory}/current`;
      yield* fs.makeDirectory(current);
      const canonical = yield* fs.realPath(current);
      const aliases = [
        { id: "fixture", label: "Current", directory: canonical },
        { id: "alias", label: "Alias", directory: canonical },
      ];
      yield* Ref.set(targets, aliases);
      const add = {
        type: "configure" as const,
        id: before.id,
        locationChange: { mode: "add" as const, directories: [canonical] },
      };
      yield* manager.mutate({ type: "batch", operations: [add] });
      yield* manager.drain;
      const added = yield* manager.snapshot;
      expect(added.skills[0]).toMatchObject({
        policy: before.policy,
        policyOrigin: before.policyOrigin,
        bindings: [...before.bindings, { directory: canonical, status: "linked" }],
      });
      const encoded = yield* encodeSnapshot(added);
      const wireSnapshot = yield* decodeSnapshot(encoded);
      expect(wireSnapshot.jobs?.at(-1)).toMatchObject({
        status: "completed",
        input: {
          targetIds: ["fixture", "alias"],
          policy: before.policy,
          locationChange: add.locationChange,
        },
      });
      expect(yield* fs.readFileString(`${current}/review/script.sh`)).toBe("first");
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
      expect((yield* Ref.get(refreshed)).map((target) => target.id)).toEqual(["fixture", "alias"]);
      yield* fs.remove(`${target}/review`);
      yield* manager.mutate({
        ...add,
        locationChange: { mode: "remove", directories: [canonical] },
      });
      yield* manager.drain;
      const removed = yield* manager.snapshot;
      expect(removed.skills[0]?.bindings).toEqual(before.bindings);
      expect(removed.jobs?.at(-1)?.status).toBe("completed");
      expect((yield* Ref.get(refreshed)).map((target) => target.id)).toEqual(["fixture", "alias"]);
      expect(yield* fs.exists(`${current}/review`)).toBe(false);
      expect(yield* fs.exists(`${target}/review`)).toBe(false);

      yield* Ref.set(targets, [{ id: "fixture", label: "Moved", directory: `${directory}/moved` }]);
      yield* manager.mutate(add);
      yield* manager.drain;
      const rejected = yield* manager.snapshot;
      expect(rejected.jobs?.at(-1)).toMatchObject({ status: "failed", reason: "not-found" });
      expect(rejected.skills[0]?.bindings).toEqual(before.bindings);
      expect(yield* fs.exists(`${directory}/moved/review`)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("keeps queued location changes readable and inert on older servers", () =>
    Effect.gen(function* () {
      const { fs, directory, targets, install, restart, restartWithFileSystem, sql, manager } =
        yield* harness;
      yield* install;
      const skill = (yield* manager.snapshot).skills[0]!;
      const first = `${directory}/first`;
      const second = `${directory}/second`;
      yield* fs.makeDirectory(first);
      yield* fs.makeDirectory(second);
      const firstDirectory = yield* fs.realPath(first);
      const secondDirectory = yield* fs.realPath(second);
      yield* Ref.update(targets, (current) => [
        ...current,
        { id: "first", label: "First", directory: firstDirectory },
        { id: "second", label: "Second", directory: secondDirectory },
      ]);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const blocked = yield* restartWithFileSystem({
        ...fs,
        symlink: (from, to) =>
          to === `${firstDirectory}/review`
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(fs.symlink(from, to)),
              )
            : fs.symlink(from, to),
      });
      const add = (directory: string) => ({
        type: "configure" as const,
        id: skill.id,
        locationChange: { mode: "add" as const, directories: [directory] },
      });
      const { payload, queuedJobs } = yield* Effect.gen(function* () {
        yield* blocked.mutate(add(firstDirectory));
        yield* Deferred.await(started);
        yield* blocked.mutate(add(secondDirectory));
        const [stored] = yield* sql<{
          payload: string;
        }>`SELECT payload FROM skill_catalog WHERE id = 1`;
        const rows = yield* sql<{
          id: string;
          status: string;
          payload: string;
        }>`SELECT id, status, payload FROM skill_jobs ORDER BY seq ASC`;
        return { payload: stored!.payload, queuedJobs: rows };
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* blocked.drain;

      // Jobs are persisted in skill_jobs so skill_catalog stays readable and inert on older servers.
      const decodedCatalog = yield* decodeCatalog(payload);
      expect(decodedCatalog.jobs).toBeUndefined();
      expect(queuedJobs.slice(-2).map((row) => row.status)).toEqual(["running", "queued"]);

      // Simulate crash recovery of the captured skill_jobs snapshot.
      yield* fs.remove(`${secondDirectory}/review`);
      yield* sql`DELETE FROM skill_jobs`;
      for (const row of queuedJobs) {
        yield* sql`INSERT INTO skill_jobs (id, status, skill_id, created_at, payload) VALUES (${row.id}, ${row.status}, ${skill.id}, ${"2026-01-01T00:00:00.000Z"}, ${row.payload})`;
      }
      const recovered = yield* restart;
      yield* recovered.drain;
      expect((yield* recovered.snapshot).jobs?.at(-1)?.status).toBe("completed");
      expect(yield* fs.readFileString(`${secondDirectory}/review/script.sh`)).toBe("first");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("resolves stored binding directories after the first install creates them", () =>
    Effect.gen(function* () {
      const { fs, directory, target, manager, install, restart } = yield* harness;
      yield* fs.makeDirectory(`${directory}/physical`);
      yield* fs.symlink(`${directory}/physical`, `${directory}/agent`);
      expect(yield* fs.exists(target)).toBe(false);
      yield* install;
      const canonical = yield* fs.realPath(target);
      const snapshot = yield* manager.snapshot;
      expect(snapshot.targets[0]?.directory).toBe(canonical);
      expect(snapshot.skills[0]?.bindings[0]).toMatchObject({
        id: "fixture",
        directory: canonical,
        status: "linked",
      });
      const recovered = yield* restart;
      expect((yield* recovered.snapshot).skills[0]?.bindings[0]?.directory).toBe(canonical);
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "copies complete skill packages, replaces directories and links, and records durable results",
    () =>
      Effect.gen(function* () {
        const { fs, source, manager, install, restart, restartWithFileSystem, busy, packages } =
          yield* harness;
        const destination = yield* fs.makeTempDirectoryScoped({ prefix: "t3-copy-destination-" });
        yield* fs.writeFile(`${source}/asset.bin`, new Uint8Array([0, 255, 42]));
        yield* fs.chmod(`${source}/script.sh`, 0o744);
        yield* install;
        const skill = (yield* manager.snapshot).skills[0]!;
        const pkg = yield* manager.exportSkill({ id: skill.id });
        expect(pkg.origin).toBeUndefined();
        const portableOrigin = {
          source: {
            id: "community",
            label: "Git / HTTP",
            kind: "skills" as const,
            enabled: true,
            registry: "https://registry.npmjs.org",
          },
          locator: "https://github.com/example/review",
          skill: "review",
        };
        expect(pkg.files.find((file) => file.path === "script.sh")?.mode).toBe(0o744);
        expect(
          (yield* manager.previewCopy({ directory: destination, names: [pkg.name] })).entries[0]
            ?.status,
        ).toBe("new");
        yield* fs.makeDirectory(`${destination}/review`);
        yield* fs.writeFileString(`${destination}/review/old.txt`, "remove me");
        expect(
          (yield* manager.previewCopy({ directory: destination, names: [pkg.name] })).entries[0]
            ?.status,
        ).toBe("directory");
        const cachePath = "__pycache__/helper.cpython-312.pyc";
        yield* fs.makeDirectory(`${source}/__pycache__`);
        yield* fs.writeFileString(`${source}/${cachePath}`, "cache");
        yield* fs.chmod(`${source}/${cachePath}`, 0o644);
        const legacy = yield* packages.inspect(source, undefined, true);
        expect(legacy.digest).not.toBe(pkg.digest);
        yield* Ref.set(busy, true);
        yield* manager.copy({
          directory: destination,
          package: {
            ...pkg,
            digest: legacy.digest,
            files: [...pkg.files, { path: cachePath, contents: "Y2FjaGU=", mode: 0o644 }],
          },
        });
        yield* manager.drain;
        expect((yield* manager.snapshot).jobs?.at(-1)?.status).toBe("waiting");
        expect(yield* fs.exists(`${destination}/review/old.txt`)).toBe(true);
        yield* Ref.set(busy, false);
        yield* manager.tick;
        yield* manager.drain;
        expect(yield* fs.exists(`${destination}/review/old.txt`)).toBe(false);
        expect(Array.from(yield* fs.readFile(`${destination}/review/asset.bin`))).toEqual([
          0, 255, 42,
        ]);
        expect((yield* fs.stat(`${destination}/review/script.sh`)).mode & 0o777).toBe(0o744);
        expect(
          (yield* manager.previewCopy({ directory: destination, names: [pkg.name] })).entries[0]
            ?.status,
        ).toBe("skill");
        const recovered = yield* restart;
        expect((yield* recovered.snapshot).jobs?.at(-1)).toMatchObject({
          status: "completed",
          input: { type: "copy", name: "review" },
        });
        const original = `${destination}/original`;
        yield* fs.rename(`${destination}/review`, original);
        yield* fs.symlink(original, `${destination}/review`);
        yield* fs.writeFileString(`${original}/keep.txt`, "untouched");
        yield* recovered.copy({ directory: destination, package: pkg });
        yield* recovered.drain;
        expect((yield* fs.lstat(`${destination}/review`)).type).toBe("Directory");
        expect(yield* fs.readFileString(`${original}/keep.txt`)).toBe("untouched");
        expect(yield* fs.exists(`${destination}/review/keep.txt`)).toBe(false);
        yield* fs.writeFileString(`${destination}/review/restore.txt`, "restore on failure");
        const failing = yield* restartWithFileSystem({
          ...fs,
          rename: (from, to) =>
            from.endsWith("/prepared")
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                  }),
                )
              : fs.rename(from, to),
        });
        const beforeFailure = yield* failing.snapshot;
        yield* failing.copy({
          directory: destination,
          package: { ...pkg, origin: { ...portableOrigin, locator: "failed-copy-source" } },
        });
        yield* failing.drain;
        expect((yield* failing.snapshot).jobs?.at(-1)?.status).toBe("failed");
        expect((yield* failing.snapshot).copiedOrigins).toEqual(beforeFailure.copiedOrigins);
        expect(yield* fs.readFileString(`${destination}/review/restore.txt`)).toBe(
          "restore on failure",
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect("persists managed location detachment before replacing its link", () =>
    Effect.gen(function* () {
      const { fs, source, manager, install, sql, restart } = yield* harness;
      const destination = yield* fs.makeTempDirectoryScoped({ prefix: "t3-copy-managed-" });
      yield* install;
      const skill = (yield* manager.snapshot).skills[0]!;
      const portableOrigin = {
        source: {
          id: "community",
          label: "Git / HTTP",
          kind: "skills" as const,
          enabled: true,
          registry: "https://registry.npmjs.org",
        },
        locator: "https://github.com/example/review",
        skill: "review",
      };
      const pkg = { ...(yield* manager.exportSkill({ id: skill.id })), origin: portableOrigin };
      yield* manager.mutate({
        type: "target.save",
        target: { id: "copy-target", label: "Copy target", directory: destination },
      });
      yield* manager.mutate({
        type: "configure",
        id: skill.id,
        policy: "pinned",
        targetIds: ["copy-target"],
      });
      yield* manager.drain;
      expect((yield* fs.lstat(`${destination}/review`)).type).toBe("SymbolicLink");
      yield* sql`CREATE TRIGGER reject_copy_detachment BEFORE UPDATE ON skill_catalog WHEN json_array_length(json_extract(NEW.payload, '$.skills[0].bindings')) = 0 BEGIN SELECT RAISE(ABORT, 'fixture'); END`;
      yield* manager.copy({ directory: destination, package: pkg });
      yield* manager.drain;
      expect((yield* manager.snapshot).jobs?.at(-1)?.status).toBe("failed");
      expect((yield* fs.lstat(`${destination}/review`)).type).toBe("SymbolicLink");
      yield* sql`DROP TRIGGER reject_copy_detachment`;
      yield* manager.copy({ directory: destination, package: pkg });
      yield* manager.drain;
      const recovered = yield* restart;
      expect((yield* recovered.snapshot).skills[0]?.bindings).toEqual([]);
      expect((yield* fs.lstat(`${destination}/review`)).type).toBe("Directory");
      yield* fs.writeFileString(`${source}/script.sh`, "second");
      const replacement = yield* recovered.exportSkill({ path: source });
      yield* sql`CREATE TRIGGER reject_copy_origin BEFORE UPDATE ON skill_catalog WHEN json_extract(NEW.payload, '$.copiedOrigins[0].origin.locator') = 'replacement-upstream' BEGIN SELECT RAISE(ABORT, 'fixture'); END`;
      yield* recovered.copy({
        directory: destination,
        package: { ...replacement, origin: { ...pkg.origin!, locator: "replacement-upstream" } },
      });
      yield* recovered.drain;
      expect((yield* recovered.snapshot).jobs?.at(-1)?.status).toBe("failed");
      expect(yield* fs.readFileString(`${destination}/review/script.sh`)).toBe("first");
      expect((yield* recovered.exportSkill({ path: `${destination}/review` })).origin).toEqual(
        pkg.origin,
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect(
    "retains copied update sources through restart, re-export and adoption without replacing destination sources",
    () =>
      Effect.gen(function* () {
        const { manager, source, install, restart } = yield* harness;
        const destination = yield* harness;
        yield* install;
        const installed = (yield* manager.snapshot).skills[0]!;
        const pkg = yield* manager.exportSkill({ id: installed.id });
        const origin = {
          source: {
            id: "community",
            label: "Team registry",
            kind: "skills" as const,
            enabled: true,
            registry: "https://registry.example.test",
          },
          locator: "https://github.com/example/team-skills",
          skill: "review",
        };
        yield* destination.manager.copy({
          directory: destination.target,
          package: { ...pkg, origin },
        });
        yield* destination.manager.drain;
        const recovered = yield* destination.restart;
        const snapshot = yield* recovered.snapshot;
        const copied = snapshot.discovered.find((entry) => entry.name === pkg.name)!;
        expect(copied.origin).toMatchObject({ locator: origin.locator, skill: origin.skill });
        expect(copied.origin?.sourceId).not.toBe("community");
        const imported = snapshot.sources.find((entry) => entry.id === copied.origin?.sourceId)!;
        expect(imported).toMatchObject({
          ...origin.source,
          id: copied.origin!.sourceId,
          executable: "",
        });
        expect(snapshot.sources.find((entry) => entry.id === "community")?.registry).toBe(
          "https://registry.npmjs.org",
        );
        yield* recovered.copy({ directory: destination.target, package: { ...pkg, origin } });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).sources).toHaveLength(snapshot.sources.length);
        const exported = yield* recovered.exportSkill({ path: copied.path });
        expect(exported.origin).toEqual({
          ...origin,
          source: { ...origin.source, id: imported.id },
        });
        yield* recovered.mutate({ type: "source.remove", sourceId: imported.id });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).jobs?.at(-1)?.reason).toBe("conflict");
        yield* destination.fs.remove(`${destination.target}/${pkg.name}`, { recursive: true });
        yield* recovered.mutate({ type: "refresh" });
        yield* recovered.mutate({ type: "source.remove", sourceId: imported.id });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).jobs?.at(-1)?.status).toBe("completed");
        expect((yield* recovered.snapshot).copiedOrigins).toEqual([]);
        yield* recovered.copy({ directory: destination.target, package: exported });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).sources).toHaveLength(snapshot.sources.length);
        const preview = yield* recovered.inspect({ type: "adopt", path: copied.path });
        expect(preview.origin).toEqual(copied.origin);
        yield* recovered.mutate({
          type: "adopt",
          mode: "takeover",
          path: copied.path,
          digest: preview.digest,
          targetIds: ["fixture"],
          policy: "notify",
        });
        yield* recovered.drain;
        const adoptedManaged = (yield* recovered.snapshot).skills[0]!;
        expect(adoptedManaged).toMatchObject({
          sourceId: imported.id,
          locator: origin.locator,
          requestedSkill: "review",
          snapshotOnly: false,
          status: "ready",
        });
        expect((yield* recovered.exportSkill({ id: adoptedManaged.id })).origin).toEqual({
          ...origin,
          source: { ...origin.source, id: imported.id },
        });
        const { origin: _origin, ...legacy } = pkg;
        yield* recovered.copy({ directory: destination.target, package: legacy });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).copiedOrigins).toEqual([]);
        expect((yield* recovered.exportSkill({ path: copied.path })).origin).toBeUndefined();
        expect((yield* manager.exportSkill({ path: source })).origin).toBeUndefined();
        expect((yield* (yield* restart).exportSkill({ id: installed.id })).origin).toBeUndefined();
        const staleLocalOrigin = {
          source: {
            id: "local",
            kind: "local" as const,
            label: "Local import",
            enabled: true,
            registry: "",
          },
          locator: "/other-machine/skill-sources/review",
          skill: "review",
        };
        const freshDest = yield* harness;
        yield* freshDest.manager.copy({
          directory: freshDest.target,
          package: { ...pkg, origin: staleLocalOrigin },
        });
        yield* freshDest.manager.drain;
        expect((yield* freshDest.manager.snapshot).copiedOrigins).toEqual([]);
        const freshCopied = (yield* freshDest.manager.snapshot).discovered.find(
          (entry) => entry.name === pkg.name,
        )!;
        expect(
          (yield* freshDest.manager.exportSkill({ path: freshCopied.path })).origin,
        ).toBeUndefined();
        const freshPreview = yield* freshDest.manager.inspect({
          type: "adopt",
          path: freshCopied.path,
        });
        expect(freshPreview.origin).toBeUndefined();
        yield* freshDest.manager.mutate({
          type: "adopt",
          mode: "takeover",
          path: freshCopied.path,
          digest: freshPreview.digest,
          targetIds: ["fixture"],
        });
        yield* freshDest.manager.drain;
        const freshAdopted = (yield* freshDest.manager.snapshot).skills[0]!;
        expect(freshAdopted).toMatchObject({
          sourceId: "local",
          snapshotOnly: true,
          failureReason: "needs-source",
        });
        expect(freshAdopted.locator).not.toBe(staleLocalOrigin.locator);
        yield* freshDest.manager.mutate({ type: "check", id: freshAdopted.id });
        yield* freshDest.manager.drain;
        expect((yield* freshDest.manager.snapshot).skills[0]).toMatchObject({
          failureReason: "needs-source",
        });
        const adoptedId = adoptedManaged.id;
        const missingDir = `${destination.directory}/missing-origin`;
        yield* destination.fs.makeDirectory(missingDir, { recursive: true });
        yield* recovered.mutate({
          type: "origin",
          id: adoptedId,
          sourceId: "local",
          locator: missingDir,
          skill: "",
        });
        yield* recovered.drain;
        yield* destination.fs.remove(missingDir, { recursive: true });
        yield* recovered.mutate({ type: "check", id: adoptedId });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).skills[0]).toMatchObject({
          status: "failed",
          failureReason: "io",
        });
        yield* recovered.mutate({
          type: "origin",
          id: adoptedId,
          sourceId: "local",
          locator: source,
          skill: "",
        });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).skills[0]).toMatchObject({
          status: "ready",
          phase: "prepared",
          failure: null,
          failureReason: null,
          locator: source,
        });
        // Non-origin failures (e.g. local-changes) must remain visible after rebinding origin.
        yield* recovered.mutate({
          type: "configure",
          id: adoptedId,
          policy: "automatic",
          targetIds: ["fixture"],
        });
        yield* recovered.drain;
        yield* destination.fs.writeFileString(
          `${destination.target}/review/script.sh`,
          "local edit",
        );
        yield* destination.fs.writeFileString(`${source}/script.sh`, "upstream edit");
        yield* recovered.mutate({ type: "update", id: adoptedId });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).skills[0]).toMatchObject({
          failureReason: "local-changes",
        });
        yield* recovered.mutate({
          type: "origin",
          id: adoptedId,
          sourceId: "local",
          locator: source,
          skill: "",
        });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).skills[0]).toMatchObject({
          failureReason: "local-changes",
        });
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect("recovers copied origins after interruption without rewriting files while busy", () =>
    Effect.gen(function* () {
      const { fs, source, target, manager, busy, restart, sql } = yield* harness;
      const pkg = yield* manager.exportSkill({ path: source });
      const origin = {
        source: {
          id: "community",
          kind: "skills" as const,
          label: "Git / HTTP",
          enabled: true,
          registry: "https://registry.npmjs.org",
        },
        locator: "https://github.com/example/review",
        skill: "review",
      };
      yield* Ref.set(busy, true);
      yield* manager.copy({ directory: target, package: { ...pkg, origin } });
      yield* manager.drain;
      const snapshot = yield* manager.snapshot;
      const beforeCatalog = yield* encodeCatalog(snapshot);
      yield* fs.makeDirectory(target, { recursive: true });
      yield* fs.copy(source, `${target}/review`);
      const runningJob = { ...snapshot.jobs!.at(-1)!, status: "running" as const };
      const runningPayload = yield* encodeJob(runningJob);
      yield* sql`UPDATE skill_jobs SET status = ${"running"}, payload = ${runningPayload} WHERE id = ${runningJob.id}`;
      const recovered = yield* restart;
      expect((yield* recovered.snapshot).jobs?.at(-1)).toMatchObject({
        status: "failed",
        reason: "interrupted",
      });
      expect((yield* recovered.exportSkill({ path: `${target}/review` })).origin).toEqual(origin);
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
      yield* fs.writeFileString(`${target}/review/script.sh`, "unreplaced content");
      yield* sql`UPDATE skill_catalog SET payload = ${beforeCatalog} WHERE id = 1`;
      yield* sql`UPDATE skill_jobs SET status = ${"running"}, payload = ${runningPayload} WHERE id = ${runningJob.id}`;
      const unchanged = yield* restart;
      expect((yield* unchanged.exportSkill({ path: `${target}/review` })).origin).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect("serializes directory export with copied content and origin replacement", () =>
    Effect.gen(function* () {
      const { fs, source, target, manager, restartWithFileSystem } = yield* harness;
      const pkg = yield* manager.exportSkill({ path: source });
      const replacing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const reading = yield* Ref.make(0);
      const observe = yield* Ref.make(false);
      const destination = `${target}/review`;
      const concurrent = yield* restartWithFileSystem({
        ...fs,
        rename: (from, to) =>
          from.endsWith("/prepared")
            ? Deferred.succeed(replacing, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(fs.rename(from, to)),
              )
            : fs.rename(from, to),
        realPath: (file) =>
          Ref.get(observe).pipe(
            Effect.flatMap((observing) =>
              observing && file === destination ? Ref.update(reading, (n) => n + 1) : Effect.void,
            ),
            Effect.andThen(fs.realPath(file)),
          ),
      });
      const origin = {
        source: {
          id: "community",
          kind: "skills" as const,
          label: "Git / HTTP",
          enabled: true,
          registry: "https://registry.npmjs.org",
        },
        locator: "https://github.com/example/review",
        skill: "review",
      };
      yield* concurrent.copy({ directory: target, package: { ...pkg, origin } });
      yield* Deferred.await(replacing);
      yield* Ref.set(observe, true);
      const exported = yield* Effect.forkScoped(concurrent.exportSkill({ path: destination }), {
        startImmediately: true,
      });
      const inspected = yield* Effect.forkScoped(
        concurrent.inspect({ type: "adopt", path: destination }),
        { startImmediately: true },
      );
      const reads = yield* Ref.get(reading);
      yield* Effect.sync(() => expect(reads).toBe(0)).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
      );
      expect((yield* Fiber.join(exported)).origin).toEqual(origin);
      expect(yield* Fiber.join(inspected)).toMatchObject({
        digest: pkg.digest,
        origin: { sourceId: "community", locator: origin.locator },
      });
      yield* concurrent.drain;
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect("rejects corrupt or escaping copies before replacing destination files", () =>
    Effect.gen(function* () {
      const { fs, source, manager, directory } = yield* harness;
      const destination = yield* fs.makeTempDirectoryScoped({ prefix: "t3-copy-validation-" });
      const pkg = yield* manager.exportSkill({ path: `${source}/SKILL.md` });
      for (const filePath of [
        "../escape",
        "/absolute",
        "nested/../../escape",
        "C:\\escape",
        "nested\\escape",
      ]) {
        const result = yield* manager
          .copy({
            directory: destination,
            package: {
              ...pkg,
              files: [...pkg.files, { path: filePath, contents: "eA==", mode: 0o644 }],
            },
          })
          .pipe(Effect.result);
        expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "invalid-package" } });
      }
      const corrupt = yield* manager
        .copy({ directory: destination, package: { ...pkg, digest: "different" } })
        .pipe(Effect.result);
      expect(corrupt).toMatchObject({ _tag: "Failure", failure: { reason: "invalid-package" } });
      for (const location of ["/", "relative", directory]) {
        expect(
          yield* manager.copy({ directory: location, package: pkg }).pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure", failure: { reason: "invalid-package" } });
      }
      yield* fs.symlink("/", `${destination}/root-alias`);
      expect(
        yield* manager
          .previewCopy({ directory: `${destination}/root-alias`, names: [pkg.name] })
          .pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "invalid-package" } });
      const staging = `${directory}/userdata/skills/copies`;
      expect(yield* fs.readDirectory(staging)).toEqual([]);
      expect(yield* fs.exists(`${destination}/review`)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect(
    "removes empty physical locations across aliases and preserves shared or populated locations",
    () =>
      Effect.gen(function* () {
        const { fs, directory, source, target, manager, reported, restart } = yield* harness;
        yield* fs.makeDirectory(target, { recursive: true });
        yield* fs.writeFileString(`${target}/notes.txt`, "Keep non-skill files");
        yield* fs.symlink(target, `${directory}/alias`);
        yield* manager.mutate({
          type: "target.save",
          target: { id: "alias", label: "Alias", directory: `${directory}/alias` },
        });
        yield* manager.mutate({
          type: "target.save",
          target: { id: "directory:shared", label: "Shared", directory: `${directory}/shared` },
        });
        yield* manager.drain;
        yield* manager.mutate({ type: "target.remove", targetId: "directory:shared" });
        yield* manager.drain;
        expect((yield* manager.snapshot).lastFailureReason).toBe("conflict");
        yield* fs.copy(source, `${target}/review`);
        yield* manager.mutate({ type: "target.remove", targetId: "alias" });
        yield* manager.drain;
        expect((yield* manager.snapshot).lastFailureReason).toBe("conflict");
        expect(
          (yield* manager.snapshot).targets.find((entry) => entry.id === "fixture")?.hasSkills,
        ).toBe(true);
        yield* fs.remove(`${target}/review`, { recursive: true });
        yield* fs.makeDirectory(`${target}/bundle`);
        yield* fs.copy(source, `${target}/bundle/review`);
        yield* Ref.set(reported, [
          { name: "review", path: `${target}/bundle/review/SKILL.md`, provider: "Fixture" },
        ]);
        yield* manager.mutate({ type: "target.remove", targetId: "alias" });
        yield* manager.drain;
        expect((yield* manager.snapshot).lastFailureReason).toBe("conflict");
        yield* fs.remove(`${target}/bundle`, { recursive: true });
        yield* Ref.set(reported, []);
        yield* manager.mutate({ type: "target.remove", targetId: "alias" });
        yield* manager.drain;
        expect((yield* manager.snapshot).targets.map((entry) => entry.id)).toEqual([
          "directory:shared",
        ]);
        expect(yield* fs.readFileString(`${target}/notes.txt`)).toBe("Keep non-skill files");
        yield* fs.copy(source, `${target}/review`);
        yield* Ref.set(reported, [
          { name: "review", path: `${directory}/alias/review/SKILL.md`, provider: "Fixture" },
        ]);
        const recovered = yield* restart;
        expect((yield* recovered.snapshot).targets.map((entry) => entry.id)).toEqual([
          "directory:shared",
        ]);
        expect((yield* recovered.snapshot).discovered).toEqual([]);
        yield* recovered.mutate({
          type: "target.save",
          target: { id: "fixture", label: "Fixture", directory: target },
        });
        yield* recovered.drain;
        expect(
          (yield* recovered.snapshot).targets.find((entry) => entry.id === "fixture")?.enabled,
        ).toBe(true);
        expect((yield* recovered.snapshot).discovered.map((entry) => entry.name)).toEqual([
          "review",
        ]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "disables a physical location and reconfigures bindings while busy without losing original files",
    () =>
      Effect.gen(function* () {
        const { fs, directory, source, target, manager, install, busy, reported, restart } =
          yield* harness;
        yield* install;
        const first = (yield* manager.snapshot).skills[0]!;
        yield* fs.copy(source, `${target}/notes`);
        yield* fs.writeFileString(
          `${target}/notes/SKILL.md`,
          "---\nname: notes\ndescription: Original notes\n---\n",
        );
        yield* fs.symlink(target, `${directory}/alias`);
        yield* Ref.set(reported, [
          { name: "notes", path: `${directory}/alias/notes/SKILL.md`, provider: "Fixture" },
        ]);
        yield* manager.mutate({
          type: "target.save",
          target: { id: "alias", label: "Alias", directory: `${directory}/alias` },
        });
        yield* manager.drain;
        expect((yield* manager.snapshot).discovered.map((entry) => entry.name)).toContain("notes");
        yield* Ref.set(busy, true);
        yield* manager.mutate({ type: "target.configure", targetId: "alias", enabled: false });
        yield* manager.drain;
        expect((yield* manager.snapshot).lastFailureReason).toBe("busy");
        expect((yield* manager.snapshot).skills[0]?.bindings).toHaveLength(1);
        yield* Ref.set(busy, false);
        yield* manager.mutate({ type: "target.configure", targetId: "alias", enabled: false });
        yield* manager.drain;
        const disabled = yield* manager.snapshot;
        expect(disabled.targets).toHaveLength(2);
        expect(disabled.targets.every((entry) => entry.enabled === false && entry.hasSkills)).toBe(
          true,
        );
        expect(disabled.skills[0]?.bindings).toEqual([]);
        expect(disabled.discovered).toEqual([]);
        expect(yield* fs.exists(`${target}/review`)).toBe(false);
        expect(yield* fs.readFileString(`${target}/notes/script.sh`)).toBe("first");
        const recovered = yield* restart;
        expect((yield* recovered.snapshot).targets.every((entry) => entry.enabled === false)).toBe(
          true,
        );
        yield* recovered.mutate({
          type: "configure",
          id: first.id,
          policy: "pinned",
          targetIds: ["fixture"],
        });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).lastFailureReason).toBe("target-disabled");
        expect((yield* recovered.snapshot).skills[0]?.bindings).toEqual([]);
        yield* recovered.mutate({ type: "target.remove", targetId: "fixture" });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).lastFailureReason).toBe("conflict");
        yield* recovered.mutate({ type: "target.configure", targetId: "fixture", enabled: true });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).targets.every((entry) => entry.enabled)).toBe(true);
        expect((yield* recovered.snapshot).discovered.map((entry) => entry.name)).toContain(
          "notes",
        );
        expect((yield* recovered.snapshot).skills[0]?.bindings).toEqual([]);
        yield* Ref.set(busy, true);
        yield* recovered.mutate({
          type: "configure",
          id: first.id,
          policy: "pinned",
          targetIds: ["fixture", "alias"],
        });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).skills[0]?.bindings).toHaveLength(1);
        expect((yield* recovered.snapshot).skills[0]?.failureReason).toBeNull();
        yield* recovered.mutate({
          type: "configure",
          id: first.id,
          policy: "pinned",
          targetIds: ["fixture", "removed-account"],
        });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).skills[0]?.failureReason).toBe("not-found");
        yield* recovered.mutate({
          type: "configure",
          id: first.id,
          policy: "pinned",
          targetIds: ["fixture", "alias"],
        });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).skills[0]?.status).toBe("ready");
        expect((yield* recovered.snapshot).skills[0]?.failureReason).toBeNull();
        expect((yield* recovered.snapshot).jobs?.at(-1)?.status).toBe("completed");
        yield* recovered.mutate({
          type: "configure",
          id: first.id,
          policy: "pinned",
          targetIds: [],
        });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).skills[0]?.bindings).toEqual([]);
        expect((yield* recovered.snapshot).jobs?.at(-1)?.status).toBe("completed");
        expect(yield* fs.exists(`${target}/review`)).toBe(false);
        expect(yield* fs.readFileString(`${target}/notes/script.sh`)).toBe("first");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("persists installer diagnostics and clears them after a successful retry", () =>
    Effect.gen(function* () {
      const { fs, directory, source, manager, restart } = yield* harness;
      const executable = `${directory}/installer.mjs`;
      yield* fs.writeFileString(
        executable,
        '#!/usr/bin/env node\nconsole.error("ERR_UNKNOWN_BUILTIN_MODULE: node:stream/promises");\nprocess.exit(1);\n',
      );
      yield* fs.chmod(executable, 0o755);
      yield* manager.mutate({
        type: "source.save",
        source: {
          id: "community",
          label: "Git / HTTP",
          kind: "skills",
          enabled: true,
          executable,
          registry: "",
        },
      });
      yield* manager.drain;
      yield* manager.mutate({ type: "source.check", sourceId: "community" });
      yield* manager.drain;
      expect(
        (yield* manager.snapshot).sources.find((entry) => entry.id === "community")?.health?.detail,
      ).toContain("node:stream/promises");
      yield* manager.mutate({
        type: "install",
        sourceId: "community",
        locator: source,
        skill: "",
        targetIds: [],
      });
      yield* manager.drain;
      const snapshot = yield* (yield* restart).snapshot;
      expect(snapshot.skills).toHaveLength(0);
      const failedJob = snapshot.jobs?.at(-1);
      expect(failedJob?.status).toBe("failed");
      expect(failedJob?.diagnostics).toContain("node:stream/promises");
      expect(snapshot.lastFailureDiagnostics).toBe(failedJob?.diagnostics);
      yield* fs.writeFileString(
        executable,
        '#!/usr/bin/env node\nimport { mkdirSync, cpSync } from "node:fs";\nmkdirSync(".agents/skills", { recursive: true });\ncpSync(process.argv[3], ".agents/skills/review", { recursive: true });\n',
      );
      yield* manager.mutate(failedJob!.input);
      yield* manager.drain;
      const retried = yield* manager.snapshot;
      expect(retried.skills).toHaveLength(1);
      expect(retried.skills[0]?.failure).toBeNull();
      expect(retried.skills[0]?.failureDiagnostics).toBeNull();
      expect(retried.lastFailureDiagnostics).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "shares a full package, detects resource changes, rolls back and only removes managed links",
    () =>
      Effect.gen(function* () {
        const { fs, source, target, manager, install } = yield* harness;
        yield* install;
        const first = (yield* manager.snapshot).skills[0]!;
        expect(first.status).toBe("ready");
        expect(first.policy).toBe("automatic");
        expect(first.sourceLabel).toBe("Local import");
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
        yield* fs.writeFileString(`${source}/script.sh`, "second");
        yield* manager.mutate({ type: "check", id: first.id });
        yield* manager.drain;
        const checked = (yield* manager.snapshot).skills[0]!;
        expect(checked.activeDigest).not.toBe(first.activeDigest);
        expect(checked.availableDigest).toBeNull();
        expect(checked.versions).toHaveLength(2);
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("second");
        yield* manager.mutate({ type: "rollback", id: first.id, digest: first.activeDigest! });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills[0]?.policy).toBe("pinned");
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
        yield* fs.remove(`${target}/review`);
        yield* fs.makeDirectory(`${target}/review`);
        yield* fs.writeFileString(`${target}/review/user.txt`, "owned by user");
        yield* manager.mutate({ type: "remove", id: first.id });
        yield* manager.drain;
        expect(yield* fs.readFileString(`${target}/review/user.txt`)).toBe("owned by user");
        expect((yield* manager.snapshot).skills[0]?.status).toBe("failed");
        yield* fs.remove(`${target}/review`, { recursive: true });
        yield* manager.mutate({ type: "remove", id: first.id });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("backs up conflicting directories and defers activation while agents are busy", () =>
    Effect.gen(function* () {
      const { fs, source, target, manager, install, busy, restart } = yield* harness;
      yield* fs.makeDirectory(`${target}/review`, { recursive: true });
      yield* fs.writeFileString(`${target}/review/SKILL.md`, "original");
      yield* Ref.set(busy, true);
      yield* install;
      const pending = (yield* manager.snapshot).skills[0]!;
      expect(pending.status).toBe("pending");
      expect(pending.activeDigest).toBeNull();
      yield* manager.mutate({ type: "remove", id: pending.id });
      yield* manager.drain;
      expect((yield* manager.snapshot).skills[0]?.status).toBe("pending");
      expect(yield* fs.readFileString(`${target}/review/SKILL.md`)).toBe("original");
      yield* Ref.set(busy, false);
      yield* manager.mutate({ type: "update", id: pending.id });
      yield* manager.drain;
      const linked = (yield* manager.snapshot).skills[0]!;
      expect(linked.bindings[0]?.status).toBe("linked");
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
      expect(yield* fs.readFileString(`${linked.backups![0]!.backup}/SKILL.md`)).toBe("original");
      yield* fs.remove(`${target}/review`);
      yield* fs.writeFileString(`${target}/review`, "another original");
      yield* manager.mutate({
        type: "configure",
        id: pending.id,
        policy: "manual",
        targetIds: ["fixture"],
      });
      yield* manager.drain;
      const configured = (yield* manager.snapshot).skills[0]!;
      expect(configured.bindings[0]?.status).toBe("linked");
      expect(configured.backups).toHaveLength(2);
      expect(yield* fs.readFileString(configured.backups![1]!.backup)).toBe("another original");
      yield* fs.remove(`${target}/review`);
      yield* fs.copy(source, `${target}/review`);
      yield* fs.writeFileString(`${source}/script.sh`, "second");
      yield* manager.mutate({ type: "update", id: pending.id });
      yield* manager.drain;
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("second");
      const recovered = yield* restart;
      expect((yield* recovered.snapshot).skills[0]?.backups).toHaveLength(3);
      yield* recovered.mutate({ type: "unmanage", id: pending.id, restore: true });
      yield* recovered.drain;
      expect((yield* recovered.snapshot).skills).toHaveLength(0);
      expect(yield* fs.readFileString(`${target}/review/SKILL.md`)).toBe("original");
      expect(yield* fs.readFileString(configured.backups![1]!.backup)).toBe("another original");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("keeps original files when backing up or linking fails and retries the binding", () =>
    Effect.gen(function* () {
      const { fs, source, target, restart, restartWithFileSystem } = yield* harness;
      for (const method of ["rename", "symlink"] as const) {
        yield* fs.makeDirectory(`${target}/review`, { recursive: true });
        yield* fs.writeFileString(`${target}/review/original.txt`, method);
        const originalPath = yield* fs.realPath(`${target}/review`);
        const failing = yield* restartWithFileSystem({
          ...fs,
          [method]: (from: string, to: string) =>
            (method === "rename" ? from : to) === originalPath
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method,
                  }),
                )
              : fs[method](from, to),
        });
        yield* failing.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: ["fixture"],
        });
        yield* failing.drain;
        expect(yield* fs.readFileString(`${target}/review/original.txt`)).toBe(method);
        expect((yield* failing.snapshot).skills[0]?.bindings[0]?.status).toBe("missing");
        const failed = (yield* failing.snapshot).skills[0]!;
        if (method === "rename") {
          yield* failing.mutate({
            type: "configure",
            id: failed.id,
            policy: failed.policy,
            targetIds: [],
          });
          yield* failing.drain;
          expect((yield* failing.snapshot).skills[0]?.bindings).toEqual([]);
          expect(yield* fs.readFileString(`${target}/review/original.txt`)).toBe(method);
        }
        const recovered = yield* restart;
        if (method === "rename") {
          yield* recovered.mutate({
            type: "configure",
            id: failed.id,
            policy: failed.policy,
            targetIds: ["fixture"],
          });
          yield* recovered.drain;
        }
        const skill = (yield* recovered.snapshot).skills[0]!;
        expect(skill.status).toBe("ready");
        expect(skill.failureReason).toBeNull();
        expect(skill.bindings[0]?.status).toBe("linked");
        expect(yield* fs.readFileString(`${skill.backups![0]!.backup}/original.txt`)).toBe(method);
        yield* recovered.mutate({ type: "remove", id: skill.id });
        yield* recovered.drain;
        expect(yield* fs.readFileString(`${target}/review/original.txt`)).toBe(method);
        yield* fs.remove(`${target}/review`, { recursive: true });
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "recovers a committed version switch without fetching and guards referenced sources and targets",
    () =>
      Effect.gen(function* () {
        const { fs, directory, source, target, manager, install, restart, sql } = yield* harness;
        yield* install;
        yield* fs.writeFileString(`${source}/script.sh`, "second");
        const first = (yield* manager.snapshot).skills[0]!;
        yield* manager.mutate({ type: "policy", id: first.id, policy: "notify" });
        yield* manager.mutate({ type: "check", id: first.id });
        yield* manager.drain;
        const catalog = yield* manager.snapshot;
        const checked = catalog.skills[0]!;
        const working = yield* fs.realPath(`${target}/review`);
        yield* fs.copy(source, working.replace(/[^/\\]+$/, "prepared"));
        const original = `${checked.bindings[0]!.directory}/review`;
        const backup = `${directory}/interrupted-backup`;
        yield* fs.remove(original);
        yield* fs.makeDirectory(original);
        yield* fs.writeFileString(`${original}/original.txt`, "interrupted original");
        yield* fs.rename(original, backup);
        const payload = yield* encodeCatalog({
          ...catalog,
          skills: [
            {
              ...checked,
              backups: [{ original, backup }],
              pendingActivation: { digest: checked.availableDigest!, workKey: "prepared" },
              status: "pending",
            },
          ],
        });
        yield* sql`UPDATE skill_catalog SET payload = ${payload} WHERE id = 1`;
        yield* fs.remove(source, { recursive: true });
        const recovered = yield* restart;
        yield* recovered.drain;
        expect((yield* recovered.snapshot).skills[0]?.status).toBe("ready");
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("second");
        yield* recovered.mutate({ type: "source.remove", sourceId: "local" });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).sources.some((entry) => entry.id === "local")).toBe(
          true,
        );
        yield* recovered.mutate({ type: "target.remove", targetId: "fixture" });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).lastFailure).toMatch(/conflicts/);
        yield* recovered.mutate({
          type: "configure",
          id: first.id,
          policy: "pinned",
          targetIds: [],
        });
        yield* recovered.drain;
        expect(yield* fs.exists(`${target}/review`)).toBe(false);
        yield* recovered.mutate({ type: "remove", id: first.id });
        yield* recovered.drain;
        expect(yield* fs.readFileString(`${target}/review/original.txt`)).toBe(
          "interrupted original",
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("rejects disabled sources and package links escaping their root", () =>
    Effect.gen(function* () {
      const { fs, directory, source, manager, install } = yield* harness;
      yield* manager.mutate({
        type: "install",
        sourceId: "meituan",
        locator: "mtsso-skills-official",
        skill: "",
        targetIds: [],
        policy: "manual",
      });
      yield* manager.drain;
      expect((yield* manager.snapshot).lastFailure).toMatch(/Enable this skill source/);
      yield* manager.mutate({ type: "source.check", sourceId: "meituan" });
      yield* manager.drain;
      expect((yield* manager.snapshot).lastFailureReason).toBe("source-disabled");
      yield* fs.writeFileString(`${directory}/private`, "secret");
      yield* fs.symlink(`${directory}/private`, `${source}/outside`);
      yield* install;
      const afterOutside = yield* manager.snapshot;
      expect(afterOutside.skills).toHaveLength(0);
      expect(afterOutside.lastFailureReason).toBe("invalid-package");
      expect(afterOutside.jobs?.at(-1)).toMatchObject({
        status: "failed",
        reason: "invalid-package",
      });
      yield* fs.remove(`${source}/outside`);
      yield* fs.copy(source, `${directory}/external-skill`);
      yield* fs.symlink(`${directory}/external-skill`, `${source}/external`);
      yield* manager.mutate({
        type: "install",
        sourceId: "local",
        locator: source,
        skill: "external",
        targetIds: [],
      });
      yield* manager.drain;
      const afterExternal = yield* manager.snapshot;
      expect(afterExternal.skills).toHaveLength(0);
      expect(afterExternal.lastFailureReason).toBe("invalid-package");
      expect(afterExternal.jobs?.at(-1)).toMatchObject({
        status: "failed",
        reason: "invalid-package",
      });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect("deduplicates physical discoveries, previews and restores a taken-over directory", () =>
    Effect.gen(function* () {
      const { fs, source, target, manager, install, restart, sql } = yield* harness;
      yield* fs.makeDirectory(target, { recursive: true });
      yield* fs.copy(source, `${target}/review`);
      yield* fs.writeFileString(
        `${target}/review/SKILL.md`,
        "---\nname: review-skill\ndescription: Review a change\n---\n",
      );
      yield* fs.writeFileString(
        `${target}/.mtskills-source.jsonl`,
        '{"skillName":"review","sourceType":"mt-name","sourceId":"review-package"}\n',
      );
      yield* manager.mutate({
        type: "target.save",
        target: { id: "alias", label: "Alias", directory: `${target}/../alias` },
      });
      yield* fs.symlink(target, `${target}/../alias`);
      yield* manager.mutate({ type: "refresh" });
      yield* manager.drain;
      const refreshed = yield* manager.snapshot;
      expect(new Set(refreshed.targets.map((entry) => entry.directory)).size).toBe(1);
      const discovered = refreshed.discovered;
      expect(discovered).toHaveLength(1);
      expect(discovered[0]?.targetIds).toHaveLength(2);
      expect(discovered[0]?.origin?.locator).toBe("review-package");
      const preview = yield* manager.inspect({ type: "adopt", path: `${target}/review` });
      yield* manager.mutate({
        type: "adopt",
        path: `${target}/review`,
        digest: preview.digest,
        mode: "copy",
        targetIds: [],
      });
      yield* manager.drain;
      const copied = (yield* manager.snapshot).skills[0]!;
      expect(copied.bindings).toHaveLength(0);
      yield* fs.remove(`${target}/.mtskills-source.jsonl`);
      yield* fs.writeFileString(`${target}/review/script.sh`, "local change");
      const changed = yield* manager.inspect({ type: "adopt", path: `${target}/review` });
      yield* manager.mutate({
        type: "adopt",
        path: `${target}/review`,
        digest: changed.digest,
        mode: "takeover",
        targetIds: ["fixture"],
      });
      yield* manager.drain;
      expect((yield* manager.snapshot).lastFailureReason).toBe("candidate-changed");
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("local change");
      yield* fs.writeFileString(`${target}/review/script.sh`, "first");
      const duplicate = `${target}/../duplicate`;
      yield* fs.makeDirectory(duplicate);
      yield* fs.copy(`${target}/review`, `${duplicate}/review-skill`);
      yield* manager.mutate({
        type: "target.save",
        target: { id: "duplicate", label: "Duplicate", directory: duplicate },
      });
      yield* manager.drain;
      yield* fs.writeFileString(`${duplicate}/review-skill/script.sh`, "different");
      yield* manager.mutate({
        type: "adopt",
        path: `${target}/review`,
        digest: preview.digest,
        mode: "takeover",
        targetIds: ["fixture", "duplicate"],
      });
      yield* manager.drain;
      expect((yield* manager.snapshot).lastFailureReason).toBe("conflict");
      expect(yield* fs.readFileString(`${duplicate}/review-skill/script.sh`)).toBe("different");
      yield* fs.writeFileString(`${duplicate}/review-skill/script.sh`, "first");
      yield* manager.mutate({
        type: "adopt",
        path: `${target}/review`,
        digest: preview.digest,
        mode: "takeover",
        targetIds: ["fixture", "alias", "duplicate"],
      });
      yield* manager.drain;
      const adopted = (yield* manager.snapshot).skills[0]!;
      expect((yield* manager.snapshot).skills).toHaveLength(1);
      expect(adopted.id).toBe(copied.id);
      expect(adopted.bindings).toHaveLength(2);
      expect(yield* fs.readLink(`${duplicate}/review-skill`)).toBe(
        yield* fs.readLink(`${target}/review`),
      );
      expect((yield* manager.snapshot).discovered).toHaveLength(0);
      expect(adopted.policy).toBe("automatic");
      expect((yield* manager.snapshot).jobs?.at(-1)).toMatchObject({
        skillId: copied.id,
        status: "completed",
        afterDigest: copied.activeDigest,
      });
      expect(adopted.sourceId).toBe("meituan");
      expect(adopted.locator).toBe("review-package");
      expect(adopted.snapshotOnly).toBe(false);
      expect(adopted.backups).toHaveLength(2);
      yield* manager.mutate({
        type: "configure",
        id: adopted.id,
        policy: adopted.policy,
        targetIds: ["alias"],
      });
      yield* manager.drain;
      expect((yield* manager.snapshot).skills[0]?.bindings[0]?.entryName).toBe("review");
      expect(yield* fs.exists(`${target}/review-skill`)).toBe(false);
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
      yield* manager.mutate({ type: "unmanage", id: adopted.id, restore: true });
      yield* manager.drain;
      expect((yield* manager.snapshot).skills).toHaveLength(0);
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
      expect((yield* fs.stat(`${target}/review`)).type).toBe("Directory");
      expect((yield* fs.stat(`${duplicate}/review-skill`)).type).toBe("Directory");
      expect(yield* fs.readFileString(`${duplicate}/review-skill/script.sh`)).toBe("first");
      yield* manager.mutate({
        type: "adopt",
        path: `${target}/review`,
        digest: preview.digest,
        mode: "takeover",
        targetIds: ["fixture", "duplicate"],
      });
      yield* manager.drain;
      const direct = (yield* manager.snapshot).skills[0]!;
      expect(direct.adoptionState).toBe("complete");
      expect(direct.backups).toHaveLength(2);
      expect(direct.bindings.every((binding) => binding.status === "linked")).toBe(true);
      expect(yield* fs.readLink(`${duplicate}/review-skill`)).toBe(
        yield* fs.readLink(`${target}/review`),
      );
      yield* manager.mutate({
        type: "adopt",
        path: `${duplicate}/review-skill`,
        digest: preview.digest,
        mode: "takeover",
        targetIds: ["duplicate"],
      });
      yield* manager.drain;
      expect((yield* manager.snapshot).lastFailureReason).toBe("conflict");
      expect((yield* manager.snapshot).skills).toHaveLength(1);
      yield* manager.mutate({ type: "unmanage", id: direct.id, restore: true });
      yield* manager.drain;
      expect((yield* fs.stat(`${target}/review`)).type).toBe("Directory");
      expect((yield* fs.stat(`${duplicate}/review-skill`)).type).toBe("Directory");
      yield* fs.remove(`${target}/review`, { recursive: true });
      yield* install;
      const installed = (yield* manager.snapshot).skills[0]!;
      yield* fs.remove(`${target}/review`);
      yield* fs.copy(source, `${target}/review`);
      const catalog = yield* manager.snapshot;
      const payload = yield* encodeCatalog({
        ...catalog,
        skills: [
          { ...installed, pendingUnmanage: { restore: false, digest: installed.activeDigest! } },
        ],
      });
      yield* sql`UPDATE skill_catalog SET payload = ${payload} WHERE id = 1`;
      const recovered = yield* restart;
      yield* recovered.drain;
      expect((yield* recovered.snapshot).skills).toHaveLength(0);
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
      expect((yield* fs.stat(`${target}/review`)).type).toBe("Directory");
      const interrupted = yield* harness;
      yield* interrupted.fs.makeDirectory(interrupted.target, { recursive: true });
      yield* interrupted.fs.copy(interrupted.source, `${interrupted.target}/review`);
      const inspection = yield* interrupted.manager.inspect({
        type: "adopt",
        path: `${interrupted.target}/review`,
      });
      yield* interrupted.manager.mutate({
        type: "adopt",
        path: `${interrupted.target}/review`,
        digest: inspection.digest,
        mode: "takeover",
        targetIds: ["fixture"],
      });
      yield* interrupted.manager.drain;
      const interruptedCatalog = yield* interrupted.manager.snapshot;
      const interruptedPayload = yield* encodeCatalog({
        ...interruptedCatalog,
        skills: interruptedCatalog.skills.map((skill) => ({
          ...skill,
          adoptionState: "preparing" as const,
        })),
      });
      yield* interrupted.sql`UPDATE skill_catalog SET payload = ${interruptedPayload} WHERE id = 1`;
      const adoptionRecovered = yield* interrupted.restart;
      yield* adoptionRecovered.drain;
      expect((yield* adoptionRecovered.snapshot).skills).toHaveLength(0);
      expect((yield* adoptionRecovered.snapshot).discovered).toHaveLength(1);
      expect(yield* interrupted.fs.readFileString(`${interrupted.target}/review/script.sh`)).toBe(
        "first",
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "waits to take over skills, survives restart, and revalidates before replacing files",
    () =>
      Effect.gen(function* () {
        const { fs, source, target, manager, busy, restart, restartWithFileSystem } =
          yield* harness;
        yield* fs.makeDirectory(target, { recursive: true });
        yield* fs.copy(source, `${target}/review`);
        const preview = yield* manager.inspect({ type: "adopt", path: `${target}/review` });
        const input = {
          type: "adopt" as const,
          path: `${target}/review`,
          digest: preview.digest,
          mode: "takeover" as const,
          targetIds: ["fixture"],
        };
        yield* Ref.set(busy, true);
        yield* manager.mutate(input);
        yield* manager.drain;
        const waiting = yield* manager.snapshot;
        expect(waiting.lastFailureReason).toBeNull();
        expect(waiting.jobs?.at(-1)).toMatchObject({ status: "waiting", finishedAt: null });
        expect(waiting.skills).toHaveLength(0);
        expect((yield* fs.stat(`${target}/review`)).type).toBe("Directory");
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
        yield* manager.mutate(input);
        yield* manager.drain;
        expect((yield* manager.snapshot).jobs).toHaveLength(1);
        const recovered = yield* restart;
        yield* recovered.drain;
        expect((yield* recovered.snapshot).jobs?.at(-1)?.status).toBe("waiting");
        yield* fs.writeFileString(`${target}/review/script.sh`, "changed while waiting");
        yield* Ref.set(busy, false);
        yield* recovered.tick;
        yield* recovered.drain;
        expect((yield* recovered.snapshot).jobs?.at(-1)).toMatchObject({
          status: "failed",
          reason: "candidate-changed",
        });
        expect((yield* recovered.snapshot).skills).toHaveLength(0);
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe(
          "changed while waiting",
        );
        yield* fs.writeFileString(`${target}/review/script.sh`, "first");
        yield* Ref.set(busy, true);
        yield* recovered.mutate(input);
        yield* recovered.drain;
        const cancelledId = (yield* recovered.snapshot).jobs!.at(-1)!.id;
        yield* recovered.mutate({ type: "cancel", id: cancelledId });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).jobs?.at(-1)).toMatchObject({
          id: cancelledId,
          status: "cancelled",
        });
        yield* Ref.set(busy, false);
        yield* recovered.tick;
        yield* recovered.drain;
        expect((yield* recovered.snapshot).skills).toHaveLength(0);
        expect((yield* fs.stat(`${target}/review`)).type).toBe("Directory");
        yield* Ref.set(busy, true);
        yield* recovered.mutate(input);
        yield* recovered.drain;
        const waitingId = (yield* recovered.snapshot).jobs!.at(-1)!.id;
        yield* Ref.set(busy, false);
        yield* recovered.tick;
        yield* recovered.drain;
        const completed = yield* recovered.snapshot;
        expect(completed.jobs?.at(-1)).toMatchObject({ id: waitingId, status: "completed" });
        expect(completed.skills[0]?.adoptionState).toBe("complete");
        expect(completed.skills[0]?.backups).toHaveLength(1);
        expect(yield* fs.readLink(`${target}/review`)).toBeTruthy();
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
        yield* recovered.mutate({ type: "cancel", id: completed.skills[0]!.id });
        yield* recovered.drain;
        expect((yield* recovered.snapshot).jobs?.at(-1)).toMatchObject({
          input: { type: "cancel", id: completed.skills[0]!.id },
          status: "completed",
        });
        yield* recovered.mutate({ type: "unmanage", id: completed.skills[0]!.id, restore: true });
        yield* recovered.drain;
        const interruptBackup = yield* Ref.make(true);
        const originalPath = yield* fs.realPath(`${target}/review`);
        const racing = yield* restartWithFileSystem({
          ...fs,
          rename: (from, to) =>
            fs
              .rename(from, to)
              .pipe(
                Effect.tap(() =>
                  from === originalPath
                    ? Ref.getAndSet(interruptBackup, false).pipe(
                        Effect.flatMap((interrupt) =>
                          interrupt ? Ref.set(busy, true) : Effect.void,
                        ),
                      )
                    : Effect.void,
                ),
              ),
        });
        yield* racing.mutate(input);
        yield* racing.drain;
        expect((yield* racing.snapshot).jobs?.at(-1)?.status).toBe("waiting");
        expect((yield* racing.snapshot).skills).toHaveLength(0);
        expect((yield* fs.stat(`${target}/review`)).type).toBe("Directory");
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
        yield* Ref.set(busy, false);
        yield* racing.tick;
        yield* racing.drain;
        expect((yield* racing.snapshot).jobs?.at(-1)?.status).toBe("completed");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "activates a waiting library copy without replaying adoption and honors cancellation",
    () =>
      Effect.gen(function* () {
        const { fs, source, manager, busy } = yield* harness;
        const preview = yield* manager.inspect({ type: "adopt", path: source });
        yield* Ref.set(busy, true);
        yield* manager.mutate({
          type: "adopt",
          path: source,
          digest: preview.digest,
          mode: "copy",
          targetIds: [],
        });
        yield* manager.drain;
        const copied = (yield* manager.snapshot).skills[0]!;
        expect(copied.status).toBe("pending");
        yield* Ref.set(busy, false);
        yield* manager.tick;
        yield* manager.drain;
        const activated = yield* manager.snapshot;
        expect(activated.skills[0]?.status).toBe("ready");
        expect(activated.skills[0]?.activeDigest).toBe(preview.digest);
        expect(activated.jobs?.some((job) => job.status === "failed")).toBe(false);
        expect(activated.jobs?.find((job) => job.input.type === "adopt")?.status).toBe("completed");
        yield* fs.copy(source, `${source}-cancelled`);
        yield* Ref.set(busy, true);
        yield* manager.mutate({
          type: "adopt",
          path: `${source}-cancelled`,
          digest: preview.digest,
          mode: "copy",
          targetIds: [],
        });
        yield* manager.drain;
        const job = (yield* manager.snapshot).jobs!.at(-1)!;
        yield* manager.mutate({ type: "cancel", id: job.id });
        yield* manager.drain;
        yield* Ref.set(busy, false);
        yield* manager.tick;
        yield* manager.drain;
        const cancelled = yield* manager.snapshot;
        expect(cancelled.jobs?.find((entry) => entry.id === job.id)?.status).toBe("cancelled");
        expect(cancelled.skills.find((skill) => skill.id === job.skillId)).toMatchObject({
          status: "ready",
          activeDigest: null,
          cancelledDigest: preview.digest,
        });
        expect(yield* fs.readFileString(`${source}-cancelled/script.sh`)).toBe("first");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("does not replace a location owned by another managed skill", () =>
    Effect.gen(function* () {
      const { fs, directory, source, target, manager, install, restart } = yield* harness;
      yield* install;
      const first = (yield* manager.snapshot).skills[0]!;
      yield* fs.copy(source, `${directory}/other-source`);
      yield* fs.writeFileString(`${directory}/other-source/script.sh`, "other skill");
      yield* manager.mutate({
        type: "install",
        sourceId: "local",
        locator: `${directory}/other-source`,
        skill: "",
        targetIds: ["fixture"],
      });
      yield* manager.drain;
      const second = (yield* manager.snapshot).skills.find((skill) => skill.id !== first.id)!;
      expect(second.bindings[0]?.status).toBe("conflict");
      expect(second.backups ?? []).toEqual([]);
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
      const recovered = yield* restart;
      expect(
        (yield* recovered.snapshot).skills.find((skill) => skill.id === second.id)?.bindings[0]
          ?.status,
      ).toBe("conflict");
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
      yield* recovered.mutate({ type: "remove", id: second.id });
      yield* recovered.drain;
      expect((yield* recovered.snapshot).skills.map((skill) => skill.id)).toEqual([first.id]);
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("protects local changes and the reviewed candidate, and pins preserved content", () =>
    Effect.gen(function* () {
      const { fs, source, target, manager, install } = yield* harness;
      yield* install;
      const first = (yield* manager.snapshot).skills[0]!;
      yield* fs.writeFileString(`${source}/script.sh`, "upstream");
      yield* fs.makeDirectory(`${target}/review/__pycache__`);
      yield* fs.writeFileString(`${target}/review/__pycache__/notes.txt`, "user notes");
      yield* fs.writeFileString(`${target}/review/script.sh`, "user edit");
      yield* manager.mutate({ type: "check", id: first.id });
      yield* manager.drain;
      expect((yield* manager.snapshot).skills[0]?.failureReason).toBe("local-changes");
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("user edit");
      for (let attempt = 0; attempt < 2; attempt++) {
        yield* manager.mutate({
          type: "configure",
          id: first.id,
          policy: first.policy,
          targetIds: ["fixture"],
        });
        yield* manager.drain;
      }
      const configured = yield* manager.snapshot;
      expect(configured.skills[0]?.failureReason).toBe("local-changes");
      expect(configured.skills[0]?.status).toBe("failed");
      expect(configured.jobs?.at(-1)?.status).toBe("completed");
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("user edit");
      const diff = yield* manager.inspect({ type: "diff", id: first.id });
      expect(diff.files).toContainEqual(
        expect.objectContaining({ path: "__pycache__/notes.txt", status: "removed" }),
      );
      expect(diff.files.find((file) => file.path === "script.sh")).toMatchObject({
        status: "changed",
        before: "user edit",
        after: "upstream",
      });
      yield* manager.mutate({
        type: "resolve",
        id: first.id,
        resolution: "upstream",
        digest: first.activeDigest!,
      });
      yield* manager.drain;
      expect((yield* manager.snapshot).skills[0]?.failureReason).toBe("candidate-changed");
      yield* manager.mutate({
        type: "resolve",
        id: first.id,
        resolution: "keep",
        digest: diff.digest,
      });
      yield* manager.drain;
      expect((yield* manager.snapshot).skills[0]?.policy).toBe("pinned");
      expect((yield* manager.snapshot).skills[0]?.activeDigest).toBe(diff.digest);
      yield* manager.mutate({ type: "check", id: first.id });
      yield* manager.drain;
      const candidate = yield* manager.inspect({ type: "diff", id: first.id });
      yield* manager.mutate({
        type: "resolve",
        id: first.id,
        resolution: "upstream",
        digest: candidate.candidateDigest!,
      });
      yield* manager.drain;
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("upstream");
      expect((yield* manager.snapshot).skills[0]?.policy).toBe("pinned");
      expect((yield* manager.snapshot).skills[0]?.versions).toContainEqual(
        expect.objectContaining({ digest: diff.digest }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "cancels waiting activation, deduplicates a batch and preserves individual results across restart",
    () =>
      Effect.gen(function* () {
        const { fs, source, target, manager, install, busy, restart } = yield* harness;
        yield* install;
        const first = (yield* manager.snapshot).skills[0]!;
        yield* fs.writeFileString(`${source}/script.sh`, "second");
        yield* Ref.set(busy, true);
        yield* manager.mutate({
          type: "batch",
          operations: [
            { type: "update", id: first.id },
            { type: "update", id: first.id },
            { type: "check", id: "missing" },
          ],
        });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills[0]?.status).toBe("pending");
        expect(
          (yield* manager.snapshot).jobs?.filter((job) => job.input.type === "update"),
        ).toHaveLength(1);
        expect(
          (yield* manager.snapshot).jobs?.find((job) => job.input.type === "check")?.reason,
        ).toBe("not-found");
        yield* manager.mutate({ type: "cancel", id: first.id });
        yield* manager.drain;
        yield* Ref.set(busy, false);
        yield* manager.tick;
        yield* manager.drain;
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
        const recovered = yield* restart;
        yield* recovered.drain;
        expect((yield* recovered.snapshot).jobs?.some((job) => job.reason === "not-found")).toBe(
          true,
        );
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "keeps unknown takeovers as snapshots and rejects stale previews and external packages",
    () =>
      Effect.gen(function* () {
        const { fs, source, target, manager, directory } = yield* harness;
        yield* fs.makeDirectory(target, { recursive: true });
        yield* fs.copy(source, `${target}/review`);
        const preview = yield* manager.inspect({ type: "adopt", path: `${target}/review` });
        yield* fs.writeFileString(`${target}/review/script.sh`, "changed since preview");
        yield* manager.mutate({
          type: "adopt",
          path: `${target}/review`,
          digest: preview.digest,
          mode: "takeover",
          targetIds: ["fixture"],
        });
        yield* manager.drain;
        expect((yield* manager.snapshot).lastFailureReason).toBe("candidate-changed");
        const fresh = yield* manager.inspect({ type: "adopt", path: `${target}/review` });
        yield* manager.mutate({
          type: "adopt",
          path: `${target}/review`,
          digest: fresh.digest,
          mode: "takeover",
          targetIds: ["fixture"],
        });
        yield* manager.drain;
        const skill = (yield* manager.snapshot).skills[0]!;
        expect(skill.snapshotOnly).toBe(true);
        expect(skill.policy).toBe("automatic");
        yield* manager.mutate({ type: "check", id: skill.id });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills[0]?.failureReason).toBe("needs-source");
        for (const policy of ["manual", "pinned", "notify", "automatic"] as const) {
          yield* manager.mutate({ type: "policy", id: skill.id, policy });
          yield* manager.drain;
          const current = (yield* manager.snapshot).skills[0]!;
          expect(current.failureReason).toBe(
            policy === "manual" || policy === "pinned" ? null : "needs-source",
          );
          expect(current.status).toBe("ready");
          expect(current.failure).toBeNull();
        }
        yield* manager.mutate({
          type: "origin",
          id: skill.id,
          sourceId: "local",
          locator: source,
          skill: "",
        });
        yield* manager.mutate({ type: "check", id: skill.id });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills[0]?.snapshotOnly).toBe(false);
        yield* fs.makeDirectory(`${directory}/plugins`, { recursive: true });
        yield* fs.copy(source, `${directory}/plugins/owned`);
        yield* manager.mutate({
          type: "adopt",
          path: `${directory}/plugins/owned`,
          digest: preview.digest,
          mode: "copy",
          targetIds: [],
        });
        yield* manager.drain;
        expect((yield* manager.snapshot).lastFailureReason).toBe("external");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each([false, true])(
    "finishes location changes independently of pending version activation (link failure: %s)",
    (linkFails) =>
      Effect.gen(function* () {
        const { fs, directory, source, target, manager, install, busy, restartWithFileSystem } =
          yield* harness;
        yield* install;
        const skill = (yield* manager.snapshot).skills[0]!;
        yield* manager.mutate({
          type: "target.save",
          target: { id: "second", label: "Second", directory: `${directory}/second` },
        });
        yield* manager.drain;
        yield* Ref.set(busy, true);
        yield* fs.writeFileString(`${source}/script.sh`, "pending update");
        yield* manager.mutate({ type: "update", id: skill.id });
        yield* manager.drain;
        const configuring = linkFails
          ? yield* restartWithFileSystem({
              ...fs,
              symlink: (from, to) =>
                to === `${directory}/second/review`
                  ? Effect.fail(
                      PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "FileSystem",
                        method: "symlink",
                      }),
                    )
                  : fs.symlink(from, to),
            })
          : manager;
        yield* configuring.mutate({
          type: "configure",
          id: skill.id,
          policy: skill.policy,
          targetIds: ["fixture", "second"],
        });
        yield* configuring.drain;
        const configured = yield* configuring.snapshot;
        expect(configured.skills[0]?.status).toBe("pending");
        expect(configured.skills[0]?.bindings.every((binding) => binding.status === "linked")).toBe(
          !linkFails,
        );
        expect(configured.jobs?.findLast((job) => job.input.type === "configure")).toMatchObject({
          status: linkFails ? "failed" : "completed",
          reason: linkFails ? "conflict" : null,
          beforeDigest: skill.activeDigest,
          afterDigest: skill.activeDigest,
        });
        if (!linkFails)
          expect(yield* fs.readFileString(`${directory}/second/review/script.sh`)).toBe("first");
        yield* configuring.mutate({ type: "cancel", id: skill.id });
        yield* configuring.drain;
        yield* Ref.set(busy, false);
        yield* configuring.tick;
        yield* configuring.drain;
        expect(
          (yield* configuring.snapshot).jobs?.findLast((job) => job.input.type === "configure")
            ?.status,
        ).toBe(linkFails ? "failed" : "completed");
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "checks daily once, applies automatically when idle, and honors notify and cancellation",
    () =>
      Effect.gen(function* () {
        const { fs, source, target, manager, install, busy } = yield* harness;
        yield* install;
        const first = (yield* manager.snapshot).skills[0]!;
        yield* fs.makeDirectory(`${target}/review/__pycache__`);
        yield* fs.writeFileString(`${target}/review/__pycache__/helper.cpython-312.pyc`, "cache");
        yield* fs.writeFileString(`${source}/script.sh`, "daily");
        yield* Ref.set(busy, true);
        yield* TestClock.adjust("1 day");
        yield* manager.tick;
        yield* manager.drain;
        expect((yield* manager.snapshot).skills[0]?.status).toBe("pending");
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
        yield* Ref.set(busy, false);
        yield* manager.tick;
        yield* manager.drain;
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("daily");
        yield* fs.writeFileString(`${source}/script.sh`, "checked");
        yield* manager.mutate({ type: "check", id: first.id });
        yield* manager.drain;
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("checked");
        yield* fs.writeFileString(`${source}/script.sh`, "cancelled");
        yield* Ref.set(busy, true);
        yield* manager.mutate({ type: "check", id: first.id });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills[0]?.status).toBe("pending");
        yield* manager.mutate({ type: "cancel", id: first.id });
        yield* manager.drain;
        yield* Ref.set(busy, false);
        yield* manager.tick;
        yield* manager.drain;
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("checked");
        yield* manager.mutate({ type: "policy", id: first.id, policy: "notify" });
        yield* manager.drain;
        yield* fs.writeFileString(`${source}/script.sh`, "notify");
        yield* TestClock.adjust("1 day");
        yield* manager.tick;
        yield* manager.drain;
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("checked");
        expect((yield* manager.snapshot).skills[0]?.availableDigest).not.toBeNull();
        const jobs = (yield* manager.snapshot).jobs?.length;
        yield* manager.tick;
        yield* manager.drain;
        expect((yield* manager.snapshot).jobs?.length).toBe(jobs);
        yield* manager.mutate({ type: "policy", id: first.id, policy: "pinned" });
        yield* manager.drain;
        const stopped = yield* manager.snapshot;
        yield* fs.writeFileString(`${source}/script.sh`, "do not update");
        yield* TestClock.adjust("1 day");
        yield* manager.tick;
        yield* manager.drain;
        expect((yield* manager.snapshot).jobs?.length).toBe(stopped.jobs?.length);
        expect((yield* manager.snapshot).skills[0]?.checkedAt).toBe(stopped.skills[0]?.checkedAt);
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("checked");
        yield* Ref.set(busy, true);
        yield* manager.mutate({ type: "policy", id: first.id, policy: "automatic" });
        yield* manager.drain;
        yield* manager.tick;
        yield* manager.drain;
        expect((yield* manager.snapshot).skills[0]?.status).toBe("pending");
        yield* manager.mutate({ type: "policy", id: first.id, policy: "notify" });
        yield* manager.drain;
        yield* Ref.set(busy, false);
        yield* manager.tick;
        yield* manager.drain;
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("checked");
        expect(
          (yield* manager.snapshot).jobs?.filter((job) => job.status === "waiting"),
        ).toHaveLength(0);
        yield* manager.mutate({ type: "update", id: first.id });
        yield* manager.drain;
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("do not update");
        yield* fs.writeFileString(`${source}/script.sh`, "automatic again");
        yield* manager.mutate({ type: "check", id: first.id });
        yield* manager.drain;
        yield* manager.mutate({ type: "policy", id: first.id, policy: "automatic" });
        yield* manager.drain;
        yield* manager.tick;
        yield* manager.drain;
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("automatic again");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect("updates and rolls back versions whose stored digest included Python caches", () =>
    Effect.gen(function* () {
      const { fs, stateDir, source, target, manager, install, restart, packages, sql } =
        yield* harness;
      yield* install;
      const catalog = yield* manager.snapshot;
      const skill = catalog.skills[0]!;
      const baselines = `${stateDir}/skills/baselines/${skill.id}`;
      const baseline = `${baselines}/${skill.activeDigest}`;
      yield* fs.makeDirectory(`${baseline}/__pycache__`);
      yield* fs.writeFileString(`${baseline}/__pycache__/helper.cpython-312.pyc`, "shipped cache");
      const legacy = yield* packages.inspect(baseline, undefined, true);
      expect(legacy.digest).not.toBe(skill.activeDigest);
      yield* fs.rename(baseline, `${baselines}/${legacy.digest}`);
      const payload = yield* encodeCatalog({
        ...catalog,
        skills: [
          {
            ...skill,
            activeDigest: legacy.digest,
            versions: [{ ...skill.versions[0]!, digest: legacy.digest }],
          },
        ],
      });
      yield* sql`UPDATE skill_catalog SET payload = ${payload} WHERE id = 1`;
      yield* fs.makeDirectory(`${target}/review/__pycache__`);
      yield* fs.writeFileString(`${target}/review/__pycache__/helper.cpython-312.pyc`, "new cache");
      yield* fs.writeFileString(`${source}/script.sh`, "second");
      const recovered = yield* restart;
      yield* recovered.mutate({ type: "check", id: skill.id });
      yield* recovered.drain;
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("second");
      yield* recovered.mutate({ type: "rollback", id: skill.id, digest: legacy.digest });
      yield* recovered.drain;
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
      expect(yield* fs.exists(`${target}/review/__pycache__/helper.cpython-312.pyc`)).toBe(false);
      yield* recovered.mutate({ type: "check", id: skill.id });
      yield* recovered.drain;
      expect((yield* recovered.snapshot).skills[0]?.failureReason).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect.each(["origin", "pending origin", "policy"] as const)(
    "cancels a queued automatic update after an intervening %s change",
    (change) =>
      Effect.gen(function* () {
        const { fs, directory, source, target, manager, install, restart, sql, busy } =
          yield* harness;
        yield* install;
        const installed = (yield* manager.snapshot).skills[0]!;
        yield* fs.writeFileString(`${source}/script.sh`, "old source candidate");
        if (change === "pending origin") yield* Ref.set(busy, true);
        else yield* manager.mutate({ type: "policy", id: installed.id, policy: "notify" });
        yield* manager.mutate({ type: "check", id: installed.id });
        if (change !== "pending origin")
          yield* manager.mutate({ type: "policy", id: installed.id, policy: "automatic" });
        yield* manager.drain;
        yield* Ref.set(busy, false);
        const snapshot = yield* manager.snapshot;
        const candidate = snapshot.skills[0]!.availableDigest!;
        const waiting = snapshot.jobs?.find((job) => job.status === "waiting");
        if (change === "pending origin") expect(waiting).toBeDefined();
        const newSource = `${directory}/new-source`;
        yield* fs.copy(source, newSource);
        yield* fs.writeFileString(`${newSource}/script.sh`, "new source candidate");
        const queued = {
          status: "queued",
          createdAt: "2026-01-01T00:00:00.000Z",
          finishedAt: null,
          reason: null,
        } as const;
        const payload = yield* encodeCatalog({
          ...snapshot,
          jobs: [
            ...(snapshot.jobs ?? []),
            {
              ...queued,
              id: "change",
              origin: "user",
              input:
                change !== "policy"
                  ? {
                      type: "origin",
                      id: installed.id,
                      sourceId: "local",
                      locator: newSource,
                      skill: "",
                    }
                  : { type: "policy", id: installed.id, policy: "notify" },
            },
            {
              ...queued,
              id: "automatic-update",
              origin: "schedule",
              input: { type: "update", id: installed.id, digest: candidate },
            },
          ],
        });
        yield* sql`UPDATE skill_catalog SET payload = ${payload} WHERE id = 1`;
        const recovered = yield* restart;
        yield* recovered.drain;
        const result = yield* recovered.snapshot;
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
        expect(result.skills[0]).toMatchObject({
          status: "ready",
          availableDigest: change === "policy" ? candidate : null,
        });
        expect(result.jobs?.find((job) => job.id === "automatic-update")).toMatchObject({
          status: "cancelled",
          beforeDigest: installed.activeDigest,
          afterDigest: installed.activeDigest,
          reason: null,
        });
        if (waiting) {
          expect(result.jobs?.find((job) => job.id === waiting.id)).toMatchObject({
            status: "cancelled",
            afterDigest: installed.activeDigest,
          });
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("replays durable queued jobs once and exposes multiple skill choices", () =>
    Effect.gen(function* () {
      const { fs, directory, source, manager, restart, sql } = yield* harness;
      const packageRoot = `${directory}/multi`;
      yield* fs.makeDirectory(packageRoot);
      yield* fs.copy(source, `${packageRoot}/one`);
      yield* fs.copy(source, `${packageRoot}/two`);
      yield* fs.writeFileString(
        `${packageRoot}/SKILL.md`,
        "---\nname: suite\ndescription: Team suite\n---\n",
      );
      yield* fs.makeDirectory(`${packageRoot}/templates`);
      yield* fs.writeFileString(
        `${packageRoot}/templates/SKILL.md`,
        "Skill template without metadata",
      );
      yield* fs.writeFileString(
        `${packageRoot}/two/SKILL.md`,
        "---\nname: second\ndescription: Another skill\n---\n",
      );
      yield* manager.mutate({
        type: "install",
        sourceId: "local",
        locator: packageRoot,
        skill: "",
        targetIds: [],
      });
      yield* manager.drain;
      const snapshot = yield* manager.snapshot;
      const failed = snapshot.skills[0]!;
      expect(failed.choices).toEqual(["suite", "review", "second"]);
      yield* manager.mutate({
        type: "configure",
        id: failed.id,
        policy: failed.policy,
        targetIds: ["fixture"],
      });
      yield* manager.drain;
      const configured = (yield* manager.snapshot).skills[0]!;
      expect(configured.failureReason).toBe("select-skill");
      expect(configured.status).toBe("failed");
      expect(configured.bindings.map((target) => target.id)).toEqual(["fixture"]);
      const payload = yield* encodeCatalog({
        ...(yield* manager.snapshot),
        jobs: [
          ...(snapshot.jobs ?? []),
          {
            id: "queued-selection",
            input: { type: "select", id: failed.id, skill: "second" },
            origin: "user",
            status: "queued",
            createdAt: "2026-01-01T00:00:00.000Z",
            finishedAt: null,
            reason: null,
          },
        ],
      });
      yield* sql`UPDATE skill_catalog SET payload = ${payload} WHERE id = 1`;
      const recovered = yield* restart;
      yield* recovered.drain;
      expect((yield* recovered.snapshot).skills[0]?.name).toBe("second");
      expect(
        (yield* recovered.snapshot).jobs?.find((job) => job.id === "queued-selection")?.status,
      ).toBe("completed");
      yield* recovered.mutate(
        skillSelection((yield* recovered.snapshot).skills[0]!, ["second", "review"]),
      );
      yield* recovered.drain;
      expect(
        (yield* recovered.snapshot).skills.map((entry) => [entry.name, entry.status]).sort(),
      ).toEqual([
        ["review", "ready"],
        ["second", "ready"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "completes deferred resolve jobs on snapshot-only skills when idle and cleans stale waiting jobs",
    () =>
      Effect.gen(function* () {
        const { fs, source, target, manager, busy, sql, restart } = yield* harness;
        const original = `${target}/local-only`;
        yield* fs.copy(source, original);
        yield* fs.writeFileString(
          `${original}/SKILL.md`,
          "---\nname: local-only\ndescription: Local skill\n---\n",
        );
        yield* manager.mutate({ type: "refresh" });
        yield* manager.drain;
        const preview = yield* manager.inspect({ type: "adopt", path: `${original}/SKILL.md` });
        yield* manager.mutate({
          type: "adopt",
          path: `${original}/SKILL.md`,
          digest: preview.digest,
          mode: "takeover",
          targetIds: ["fixture"],
        });
        yield* manager.drain;
        const adopted = (yield* manager.snapshot).skills[0]!;
        expect(adopted.snapshotOnly).toBe(true);
        yield* fs.writeFileString(`${target}/local-only/script.sh`, "edited-locally");
        const diff = yield* manager.inspect({ type: "diff", id: adopted.id });
        yield* Ref.set(busy, true);
        yield* manager.mutate({
          type: "resolve",
          id: adopted.id,
          resolution: "keep",
          digest: diff.digest,
        });
        yield* manager.drain;
        const waitingSnapshot = yield* manager.snapshot;
        expect(waitingSnapshot.skills[0]?.status).toBe("pending");
        expect(waitingSnapshot.skills[0]?.policy).toBe("pinned");
        const resolveJob = waitingSnapshot.jobs?.find((job) => job.input.type === "resolve");
        expect(resolveJob?.status).toBe("waiting");
        expect(resolveJob?.finishedAt).toBeNull();
        yield* Ref.set(busy, false);
        yield* manager.tick;
        yield* manager.drain;
        const healed = yield* manager.snapshot;
        expect(healed.skills[0]?.status).toBe("ready");
        expect(healed.skills[0]?.activeDigest).toBe(diff.digest);
        expect(healed.skills[0]?.availableDigest).toBeNull();
        expect(healed.jobs?.find((job) => job.id === resolveJob?.id)?.status).toBe("completed");
        // Changing policy to pinned clears persisted needs-source failure.
        const payload = yield* encodeCatalog({
          ...healed,
          jobs: [
            ...(healed.jobs ?? []),
            {
              id: "stale-waiting-resolve",
              input: {
                type: "resolve",
                id: adopted.id,
                resolution: "upstream",
                digest: diff.digest,
              },
              origin: "user",
              status: "waiting",
              createdAt: "2026-01-01T00:00:00.000Z",
              finishedAt: "2026-01-01T00:00:01.000Z",
              skillId: adopted.id,
              reason: null,
            },
          ],
        });
        yield* sql`UPDATE skill_catalog SET payload = ${payload} WHERE id = 1`;
        const restarted = yield* restart;
        yield* restarted.tick;
        yield* restarted.drain;
        expect(
          (yield* restarted.snapshot).jobs?.find((job) => job.id === "stale-waiting-resolve")
            ?.status,
        ).toBe("cancelled");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "skips daily retries for failed initial installs, ignores unchanged local edits, and restores removed targets",
    () =>
      Effect.gen(function* () {
        const { fs, directory, source, target, targets, manager, busy, install } = yield* harness;
        // 1. Failed initial install leaves no ghost skill and triggers no daily retries.
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: `${directory}/does-not-exist`,
          skill: "",
          targetIds: ["fixture"],
        });
        yield* manager.drain;
        const afterMissing = yield* manager.snapshot;
        expect(afterMissing.skills).toHaveLength(0);
        expect(afterMissing.jobs?.at(-1)?.status).toBe("failed");
        const jobsBeforeTick = afterMissing.jobs?.length ?? 0;
        yield* TestClock.adjust("25 hours");
        yield* manager.tick;
        yield* manager.drain;
        expect((yield* manager.snapshot).jobs?.length ?? 0).toBe(jobsBeforeTick);

        // Multi-skill select-skill placeholder stays removable while busy and skips daily retries.
        const multiRoot = `${directory}/multi-select`;
        yield* fs.makeDirectory(`${multiRoot}/one`, { recursive: true });
        yield* fs.makeDirectory(`${multiRoot}/two`, { recursive: true });
        yield* fs.writeFileString(
          `${multiRoot}/one/SKILL.md`,
          "---\nname: one\ndescription: One\n---\nOne.\n",
        );
        yield* fs.writeFileString(
          `${multiRoot}/two/SKILL.md`,
          "---\nname: two\ndescription: Two\n---\nTwo.\n",
        );
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: multiRoot,
          skill: "",
          targetIds: ["fixture"],
        });
        yield* manager.drain;
        const placeholder = (yield* manager.snapshot).skills[0]!;
        expect(placeholder.activeDigest).toBeNull();
        expect(placeholder.failureReason).toBe("select-skill");
        const jobsBeforeSelectTick = (yield* manager.snapshot).jobs?.length ?? 0;
        yield* TestClock.adjust("25 hours");
        yield* manager.tick;
        yield* manager.drain;
        expect((yield* manager.snapshot).jobs?.length ?? 0).toBe(jobsBeforeSelectTick);
        yield* Ref.set(busy, true);
        yield* manager.mutate({ type: "remove", id: placeholder.id });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills).toHaveLength(0);
        yield* Ref.set(busy, false);

        // 2. Unchanged upstream does not fail with local-changes, and .cache is ignored on updates.
        yield* install;
        const installed = (yield* manager.snapshot).skills[0]!;
        yield* fs.writeFileString(`${target}/review/notes.txt`, "local note");
        yield* manager.mutate({ type: "check", id: installed.id });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills[0]?.status).toBe("ready");
        expect((yield* manager.snapshot).skills[0]?.failureReason).toBeNull();
        yield* fs.remove(`${target}/review/notes.txt`);
        yield* fs.makeDirectory(`${target}/review/.cache`, { recursive: true });
        yield* fs.writeFileString(`${target}/review/.cache/state.json`, "{}");
        yield* fs.writeFileString(`${source}/script.sh`, "second");
        yield* manager.mutate({ type: "update", id: installed.id });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills[0]?.status).toBe("ready");
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("second");

        // 3. Removed host targets are exposed and can be restored via target.configure.
        const secondDir = `${directory}/antigravity/skills`;
        yield* Ref.set(targets, [
          { id: "fixture", label: "Fixture", directory: target },
          { id: "antigravity", label: "Antigravity", directory: secondDir },
        ]);
        yield* manager.mutate({ type: "target.remove", targetId: "antigravity" });
        yield* manager.drain;
        const afterRemove = yield* manager.snapshot;
        expect(afterRemove.targets.map((entry) => entry.id)).toEqual(["fixture"]);
        expect(afterRemove.removedTargets?.map((entry) => entry.id)).toEqual(["antigravity"]);
        yield* manager.mutate({
          type: "target.configure",
          targetId: "antigravity",
          enabled: true,
        });
        yield* manager.drain;
        const afterRestore = yield* manager.snapshot;
        expect(afterRestore.targets.map((entry) => entry.id)).toContain("antigravity");
        expect(afterRestore.removedTargets).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "auto-restores a previously removed provider directory when settings enable that provider",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-sync-" });
        const sharedDir = `${directory}/shared`;
        const antigravityDir = `${directory}/antigravity/skills`;
        const hostTargets = yield* Ref.make<ReadonlyArray<SkillTarget>>([
          { id: "directory:shared", label: "Shared skills", directory: sharedDir },
          { id: "antigravity", label: "Antigravity", directory: antigravityDir },
        ]);
        const changes = yield* PubSub.unbounded<ServerSettings>();
        const baseSettings = Context.get(
          yield* Layer.build(Settings.ServerSettingsService.layerTest()),
          Settings.ServerSettingsService,
        );
        const settingsLayer = Layer.succeed(Settings.ServerSettingsService, {
          ...baseSettings,
          subscribeChanges: PubSub.subscribe(changes).pipe(
            Effect.map((sub) => Stream.fromSubscription(sub)),
          ),
        });
        const manager = Context.get(
          yield* Layer.build(
            SkillManager.layer.pipe(
              Layer.provide(settingsLayer),
              Layer.provide(SkillPackages.layer),
              Layer.provide(SkillProjectionRegistry.layer),
              Layer.provide(SkillSyncStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
              Layer.provide(
                Layer.succeed(SkillHost.SkillHost, {
                  targets: Ref.get(hostTargets),
                  discovered: Effect.succeed([]),
                  busy: Effect.succeed(false),
                  refresh: () => Effect.void,
                }),
              ),
              Layer.provide(ServerConfig.layerTest(directory, directory)),
            ),
          ),
          SkillManager.SkillManager,
        );
        // Remove antigravity while present, then disable it, then re-enable it via settings change.
        yield* manager.mutate({ type: "target.remove", targetId: "antigravity" });
        yield* manager.drain;
        expect((yield* manager.snapshot).removedTargets?.map((entry) => entry.id)).toEqual([
          "antigravity",
        ]);
        const waitForDisabled = yield* manager.changes.pipe(
          Stream.filter((snap) => !snap.removedTargets?.length),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Ref.set(hostTargets, [
          { id: "directory:shared", label: "Shared skills", directory: sharedDir },
        ]);
        yield* PubSub.publish(changes, DEFAULT_SERVER_SETTINGS);
        yield* Fiber.join(waitForDisabled);
        const waitForAntigravity = yield* manager.changes.pipe(
          Stream.filter((snap) => snap.targets.some((entry) => entry.id === "antigravity")),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Ref.set(hostTargets, [
          { id: "directory:shared", label: "Shared skills", directory: sharedDir },
          { id: "antigravity", label: "Antigravity", directory: antigravityDir },
        ]);
        yield* PubSub.publish(changes, DEFAULT_SERVER_SETTINGS);
        yield* Fiber.join(waitForAntigravity);
        const restored = yield* manager.snapshot;
        expect(restored.targets.map((entry) => entry.id)).toContain("antigravity");
        expect(restored.removedTargets).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "reconciles bindingScope all skills across newly enabled, renamed, excluded, and deleted locations",
    () =>
      Effect.gen(function* () {
        const { fs, directory, source, target, targets, manager } = yield* harness;
        const extraDir = `${directory}/extra/skills`;
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: ["fixture"],
          bindingScope: "all",
        });
        yield* manager.drain;
        const installed = (yield* manager.snapshot).skills[0]!;
        expect(installed.bindingScope).toBe("all");
        expect(installed.bindings.map((binding) => binding.id)).toEqual(["fixture"]);

        // Saving a new custom target automatically links bindingScope: "all" skills.
        yield* manager.mutate({
          type: "target.save",
          target: { id: "custom:extra", label: "Extra CLI", directory: extraDir },
        });
        yield* manager.drain;
        expect(yield* fs.readFileString(`${extraDir}/review/script.sh`)).toBe("first");
        expect(
          (yield* manager.snapshot).skills[0]?.bindings.map((binding) => binding.id).toSorted(),
        ).toEqual(["custom:extra", "fixture"]);

        // Explicitly removing a location from an "all" skill records it in excludedDirectories.
        const canonicalExtra = yield* fs.realPath(extraDir);
        yield* manager.mutate({
          type: "configure",
          id: installed.id,
          locationChange: { mode: "remove", directories: [canonicalExtra] },
        });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills[0]?.excludedDirectories).toEqual([canonicalExtra]);
        expect(yield* fs.exists(`${extraDir}/review`)).toBe(false);

        // Refreshing does not re-link an excluded directory.
        yield* manager.mutate({ type: "refresh" });
        yield* manager.drain;
        expect(yield* fs.exists(`${extraDir}/review`)).toBe(false);

        // Re-enabling bindingScope: "all" clears exclusions and re-links the location.
        yield* manager.mutate({
          type: "configure",
          id: installed.id,
          bindingScope: "all",
        });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills[0]?.excludedDirectories).toEqual([]);
        expect(yield* fs.readFileString(`${extraDir}/review/script.sh`)).toBe("first");

        // Renaming a provider target updates binding labels, and deleting a target prunes dead bindings.
        yield* Ref.set(targets, [{ id: "fixture", label: "Fixture Renamed", directory: target }]);
        yield* manager.mutate({ type: "refresh" });
        yield* manager.drain;
        expect(
          (yield* manager.snapshot).skills[0]?.bindings.find((binding) => binding.id === "fixture")
            ?.label,
        ).toBe("Fixture Renamed");

        yield* Ref.set(targets, []);
        yield* manager.mutate({ type: "refresh" });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills[0]?.bindings.map((binding) => binding.id)).toEqual([
          "custom:extra",
        ]);
        expect(yield* fs.exists(`${target}/review`)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("deduplicates repository fetches across queued sibling skills in one batch", () =>
    Effect.gen(function* () {
      const { fs, directory, stateDir, manager } = yield* harness;
      const repo = `${directory}/shared-repo`;
      yield* fs.makeDirectory(`${repo}/alpha`, { recursive: true });
      yield* fs.makeDirectory(`${repo}/beta`, { recursive: true });
      yield* fs.writeFileString(
        `${repo}/alpha/SKILL.md`,
        "---\nname: alpha\ndescription: Alpha skill\n---\nAlpha v1\n",
      );
      yield* fs.writeFileString(
        `${repo}/beta/SKILL.md`,
        "---\nname: beta\ndescription: Beta skill\n---\nBeta v1\n",
      );
      const countFile = `${directory}/invocations.txt`;
      yield* fs.writeFileString(countFile, "0");
      const executable = `${directory}/skills-cli.mjs`;
      const encodedCountFile = yield* encodeJsonString(countFile);
      yield* fs.writeFileString(
        executable,
        `#!/usr/bin/env node
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const count = Number(readFileSync(${encodedCountFile}, "utf8").trim()) + 1;
writeFileSync(${encodedCountFile}, String(count));
mkdirSync(".agents/skills", { recursive: true });
const locator = process.argv[3];
const skillFlagIndex = process.argv.indexOf("--skill");
const selected = skillFlagIndex >= 0 ? process.argv[skillFlagIndex + 1] : "*";
if (selected === "*" || !selected) {
  cpSync(locator + "/alpha", ".agents/skills/alpha", { recursive: true });
  cpSync(locator + "/beta", ".agents/skills/beta", { recursive: true });
} else {
  cpSync(locator + "/" + selected, ".agents/skills/" + selected, { recursive: true });
}
`,
      );
      yield* fs.chmod(executable, 0o755);
      yield* manager.mutate({
        type: "source.save",
        source: {
          id: "community",
          label: "Git / HTTP",
          kind: "skills",
          enabled: true,
          executable,
          registry: "",
        },
      });
      yield* manager.mutate({
        type: "install",
        sourceId: "community",
        locator: repo,
        skill: "alpha",
        targetIds: ["fixture"],
      });
      yield* manager.mutate({
        type: "install",
        sourceId: "community",
        locator: repo,
        skill: "beta",
        targetIds: ["fixture"],
      });
      yield* manager.drain;
      const before = (yield* manager.snapshot).skills;
      const alpha = before.find((entry) => entry.name === "alpha")!;
      const beta = before.find((entry) => entry.name === "beta")!;

      // Update both upstream skills, reset counter, and check both in one batch.
      yield* fs.writeFileString(
        `${repo}/alpha/SKILL.md`,
        "---\nname: alpha\ndescription: Alpha skill\n---\nAlpha v2\n",
      );
      yield* fs.writeFileString(
        `${repo}/beta/SKILL.md`,
        "---\nname: beta\ndescription: Beta skill\n---\nBeta v2\n",
      );
      yield* fs.writeFileString(countFile, "0");
      yield* manager.mutate({
        type: "batch",
        operations: [
          { type: "check", id: alpha.id },
          { type: "check", id: beta.id },
        ],
      });
      yield* manager.drain;

      expect((yield* fs.readFileString(countFile)).trim()).toBe("1");
      const after = (yield* manager.snapshot).skills;
      expect(after.find((entry) => entry.id === alpha.id)?.versions).toHaveLength(2);
      expect(after.find((entry) => entry.id === beta.id)?.versions).toHaveLength(2);
      const remainingStaging = yield* fs
        .readDirectory(`${stateDir}/skills/staging`)
        .pipe(Effect.orElseSucceed(() => []));
      expect(remainingStaging).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "collects unreferenced working directories and trims excess versions during idle tick",
    () =>
      Effect.gen(function* () {
        const { fs, source, stateDir, manager, install } = yield* harness;
        yield* install;
        const skillId = (yield* manager.snapshot).skills[0]!.id;
        for (let iteration = 2; iteration <= 7; iteration += 1) {
          yield* fs.writeFileString(`${source}/script.sh`, `version-${iteration}`);
          yield* manager.mutate({ type: "update", id: skillId });
          yield* manager.drain;
        }
        expect((yield* manager.snapshot).skills[0]?.versions).toHaveLength(7);
        expect(
          (yield* fs.readDirectory(`${stateDir}/skills/working/${skillId}`)).length,
        ).toBeGreaterThan(1);

        yield* manager.tick;

        const after = (yield* manager.snapshot).skills[0]!;
        expect(after.versions).toHaveLength(5);
        expect(after.versions.some((version) => version.digest === after.activeDigest)).toBe(true);
        expect(yield* fs.readDirectory(`${stateDir}/skills/working/${skillId}`)).toEqual([
          after.workKey,
        ]);
        expect(yield* fs.readDirectory(`${stateDir}/skills/versions/${skillId}`)).toHaveLength(5);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("gates storage GC on dirty state with an hourly fallback", () =>
    Effect.gen(function* () {
      const { fs, source, stateDir, manager, install } = yield* harness;
      yield* install;
      const skillId = (yield* manager.snapshot).skills[0]!.id;
      const orphan = `${stateDir}/skills/working/${skillId}/w-orphan`;

      // The first idle tick is dirty and collects crash leftovers.
      yield* fs.makeDirectory(orphan, { recursive: true });
      yield* manager.tick;
      expect(yield* fs.exists(orphan)).toBe(false);

      // A clean tick within the fallback window does not rescan the tree.
      yield* fs.makeDirectory(orphan, { recursive: true });
      yield* manager.tick;
      expect(yield* fs.exists(orphan)).toBe(true);

      // Any mutation re-marks the store dirty for the next tick.
      yield* manager.mutate({
        type: "source.save",
        source: {
          id: "local",
          label: "Local import",
          kind: "local",
          enabled: true,
          executable: "",
          registry: "",
        },
      });
      yield* manager.drain;
      yield* manager.tick;
      expect(yield* fs.exists(orphan)).toBe(false);

      // GC persists trimmed versions without re-dirtying itself, so the next tick stays idle.
      for (let iteration = 2; iteration <= 7; iteration += 1) {
        yield* fs.writeFileString(`${source}/script.sh`, `version-${iteration}`);
        yield* manager.mutate({ type: "update", id: skillId });
        yield* manager.drain;
      }
      yield* manager.tick;
      expect((yield* manager.snapshot).skills[0]?.versions).toHaveLength(5);
      yield* fs.makeDirectory(orphan, { recursive: true });
      yield* manager.tick;
      expect(yield* fs.exists(orphan)).toBe(true);

      // Without mutations the hourly fallback still collects.
      yield* TestClock.adjust("1 hour");
      yield* manager.tick;
      expect(yield* fs.exists(orphan)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "views full text of a single managed or discovered skill including large SKILL.md files and nested references",
    () =>
      Effect.gen(function* () {
        const { fs, directory, source, manager, install } = yield* harness;
        const largeBody = `# Large skill\n${"line-content\n".repeat(900)}`;
        const largeSkill = `---\nname: review\ndescription: Review changes\n---\n${largeBody}`;
        yield* fs.writeFileString(`${source}/SKILL.md`, largeSkill);
        yield* fs.makeDirectory(`${source}/references`, { recursive: true });
        yield* fs.writeFileString(`${source}/references/guide.md`, "# Reference guide\n");
        yield* install;

        const skillId = (yield* manager.snapshot).skills[0]!.id;
        const managedView = yield* manager.inspect({ type: "view", source: { id: skillId } });
        expect(managedView.name).toBe("review");
        expect(managedView.directory).toBeTruthy();
        expect(managedView.truncated).toBe(false);
        expect(managedView.files.find((file) => file.path === "SKILL.md")?.after).toBe(largeSkill);

        const referenceView = yield* manager.inspect({
          type: "view",
          source: { id: skillId },
          file: "references/guide.md",
        });
        expect(referenceView.files.find((file) => file.path === "references/guide.md")?.after).toBe(
          "# Reference guide\n",
        );

        const outsideResult = yield* manager
          .inspect({ type: "view", source: { id: skillId }, file: "../escape.txt" })
          .pipe(Effect.result);
        expect(outsideResult._tag).toBe("Failure");

        const discoveredDir = `${directory}/unmanaged-skill`;
        yield* fs.makeDirectory(discoveredDir, { recursive: true });
        yield* fs.writeFileString(
          `${discoveredDir}/SKILL.md`,
          "---\nname: extra\ndescription: Extra skill\n---\nHello world\n",
        );
        const discoveredView = yield* manager.inspect({
          type: "view",
          source: { path: `${discoveredDir}/SKILL.md` },
        });
        expect(discoveredView.name).toBe("extra");
        expect(discoveredView.directory).toBe(yield* fs.realPath(discoveredDir));
        expect(discoveredView.files.find((file) => file.path === "SKILL.md")?.after).toContain(
          "Hello world",
        );

        const compactSkill = "---\nname: review\ndescription: Review changes\n---\nCompact\n";
        const compacted = yield* manager.edit({
          type: "edit",
          id: skillId,
          digest: managedView.digest,
          content: compactSkill,
        });
        yield* manager.edit({
          type: "edit",
          id: skillId,
          digest: compacted.digest,
          file: "references/oversized.md",
          content: "x".repeat(9000),
        });
        const truncatedSecondary = yield* manager.inspect({
          type: "view",
          source: { id: skillId },
        });
        expect(truncatedSecondary.files.find((file) => file.path === "SKILL.md")?.after).toBe(
          compactSkill,
        );
        expect(
          truncatedSecondary.files.find((file) => file.path === "references/oversized.md")?.after,
        ).toBe("");
        expect(truncatedSecondary.truncated).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("views managed files by line range without the original import locator", () =>
    Effect.gen(function* () {
      const { fs, source, manager, install } = yield* harness;
      const body = Array.from({ length: 5 }, (_, index) => `line-${index + 1}\n`).join("");
      yield* fs.writeFileString(
        `${source}/SKILL.md`,
        `---\nname: review\ndescription: Review a change\n---\n${body}`,
      );
      yield* fs.makeDirectory(`${source}/references`, { recursive: true });
      yield* fs.writeFileString(`${source}/references/guide.md`, "alpha\nbeta\ngamma\n");
      yield* install;
      const id = (yield* manager.snapshot).skills[0]!.id;

      const paged = yield* manager.inspect({
        type: "view",
        source: { id },
        file: "SKILL.md",
        startLine: 5,
        maxLines: 2,
      });
      expect(paged.files.find((file) => file.path === "SKILL.md")?.after).toBe("line-1\nline-2\n");
      expect(paged.truncated).toBe(true);
      expect(
        paged.files.filter((file) => file.path !== "SKILL.md").every((file) => file.after === ""),
      ).toBe(true);

      const reference = yield* manager.inspect({
        type: "view",
        source: { id },
        file: "references/guide.md",
        startLine: 2,
      });
      expect(reference.files.find((file) => file.path === "references/guide.md")?.after).toBe(
        "beta\ngamma\n",
      );
      expect(reference.truncated).toBe(false);

      for (const file of ["../escape.txt", "/etc/passwd", "references\\guide.md"]) {
        const result = yield* manager
          .inspect({ type: "view", source: { id }, file })
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") expect(result.failure.reason).toBe("invalid-package");
      }

      // A managed copy stays readable after its import locator disappears.
      yield* fs.remove(source, { recursive: true });
      const offline = yield* manager.inspect({ type: "view", source: { id } });
      expect(offline.files.find((file) => file.path === "SKILL.md")?.after).toContain("line-5");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("edits managed text, pins the result, and keeps job history free of file bodies", () =>
    Effect.gen(function* () {
      const { fs, target, refreshed, manager, install, busy } = yield* harness;
      yield* install;
      const original = (yield* manager.snapshot).skills[0]!;
      const digest = original.activeDigest!;
      const next = "---\nname: review\ndescription: Updated review\n---\nBody v1\n";

      const first = yield* manager.edit({ type: "edit", id: original.id, digest, content: next });
      expect(first.digest).not.toBe(digest);
      const edited = (yield* manager.snapshot).skills[0]!;
      expect(edited).toMatchObject({
        activeDigest: first.digest,
        description: "Updated review",
        policy: "pinned",
        policyOrigin: "explicit",
        status: "ready",
      });
      expect(edited.versions.map((version) => version.digest)).toEqual(
        expect.arrayContaining([digest, first.digest]),
      );
      expect(yield* fs.readFileString(`${target}/review/SKILL.md`)).toBe(next);
      expect((yield* Ref.get(refreshed)).map((target) => target.id)).toContain("fixture");
      const job = (yield* manager.snapshot).jobs?.find((entry) => entry.input.type === "edit");
      expect(job?.status).toBe("completed");
      expect(job?.afterDigest).toBe(first.digest);
      expect(job?.input).toEqual({ type: "edit", id: original.id, digest });
      expect(JSON.stringify((yield* manager.snapshot).jobs)).not.toContain("Body v1");

      // Edits apply immediately even while agents are busy; an edit is not a background update.
      yield* Ref.set(busy, true);
      const second = yield* manager.edit({
        type: "edit",
        id: original.id,
        digest: first.digest,
        oldText: "Body v1",
        newText: "Body v2",
      });
      expect(second.digest).not.toBe(first.digest);
      expect(yield* fs.readFileString(`${target}/review/SKILL.md`)).toContain("Body v2");
      expect((yield* manager.snapshot).skills[0]?.activeDigest).toBe(second.digest);
      yield* Ref.set(busy, false);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("replaces text literally, creates nested files, deletes them, and keeps modes", () =>
    Effect.gen(function* () {
      const { fs, source, target, manager, install } = yield* harness;
      yield* fs.chmod(`${source}/script.sh`, 0o755);
      yield* fs.writeFileString(`${source}/notes.txt`, "one two two\n");
      yield* install;
      const id = (yield* manager.snapshot).skills[0]!.id;
      let digest = (yield* manager.snapshot).skills[0]!.activeDigest!;

      const replaced = yield* manager.edit({
        type: "edit",
        id,
        digest,
        file: "notes.txt",
        oldText: "one",
        newText: "$& $1",
      });
      expect(yield* fs.readFileString(`${target}/review/notes.txt`)).toBe("$& $1 two two\n");

      const ambiguous = yield* manager
        .edit({
          type: "edit",
          id,
          digest: replaced.digest,
          file: "notes.txt",
          oldText: "two",
          newText: "x",
        })
        .pipe(Effect.result);
      expect(ambiguous._tag).toBe("Failure");
      if (ambiguous._tag === "Failure") expect(ambiguous.failure.reason).toBe("conflict");
      expect(yield* fs.readFileString(`${target}/review/notes.txt`)).toBe("$& $1 two two\n");

      const all = yield* manager.edit({
        type: "edit",
        id,
        digest: replaced.digest,
        file: "notes.txt",
        oldText: "two",
        newText: "z",
        replaceAll: true,
      });
      expect(yield* fs.readFileString(`${target}/review/notes.txt`)).toBe("$& $1 z z\n");

      const script = yield* manager.edit({
        type: "edit",
        id,
        digest: all.digest,
        file: "script.sh",
        oldText: "first",
        newText: "second",
      });
      expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("second");
      expect(((yield* fs.stat(`${target}/review/script.sh`)).mode & 0o777).toString(8)).toBe("755");

      const created = yield* manager.edit({
        type: "edit",
        id,
        digest: script.digest,
        file: "references/deep/guide.md",
        content: "deep\n",
      });
      expect(yield* fs.readFileString(`${target}/review/references/deep/guide.md`)).toBe("deep\n");

      const deleted = yield* manager.edit({
        type: "edit",
        id,
        digest: created.digest,
        file: "references/deep/guide.md",
        delete: true,
      });
      expect(yield* fs.exists(`${target}/review/references`)).toBe(false);

      const removedScript = yield* manager.edit({
        type: "edit",
        id,
        digest: deleted.digest,
        file: "script.sh",
        delete: true,
      });
      expect(yield* fs.exists(`${target}/review/script.sh`)).toBe(false);
      digest = removedScript.digest;
      expect((yield* manager.snapshot).skills[0]?.activeDigest).toBe(digest);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("rejects unsafe, stale, or invalid edits without damaging the active skill", () =>
    Effect.gen(function* () {
      const { fs, directory, source, stateDir, target, manager, install } = yield* harness;
      yield* fs.writeFileString(`${source}/blob.bin`, "a\u0000b");
      yield* fs.writeFile(`${source}/non-utf8.txt`, new Uint8Array([0xff, 0xfe, 0x61]));
      yield* install;
      const id = (yield* manager.snapshot).skills[0]!.id;
      const originalDigest = (yield* manager.snapshot).skills[0]!.activeDigest!;
      const originalText = yield* fs.readFileString(`${target}/review/SKILL.md`);
      const advanced = yield* manager.edit({
        type: "edit",
        id,
        digest: originalDigest,
        oldText: "Review it.",
        newText: "Review carefully.",
      });
      const kept = yield* fs.readFileString(`${target}/review/SKILL.md`);
      const reject = (action: SkillEditAction, reason: string) =>
        Effect.gen(function* () {
          const result = yield* manager.edit(action).pipe(Effect.result);
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure") expect(result.failure.reason).toBe(reason);
        });
      const content = (overrides: Partial<SkillEditAction>): SkillEditAction => ({
        type: "edit",
        id,
        digest: advanced.digest,
        content: "x",
        ...overrides,
      });

      yield* reject(
        { type: "edit", id, digest: originalDigest, content: "stale\n" },
        "candidate-changed",
      );
      for (const file of [
        "../escape.txt",
        "/absolute.txt",
        "dir\\file.txt",
        "nul\u0000name.txt",
        ".git/config",
        ".cache/artifact",
        "node_modules/pkg/index.js",
        ".DS_Store",
        "__pycache__/module.pyc",
      ])
        yield* reject(content({ file }), "invalid-package");
      yield* reject({ type: "edit", id, digest: advanced.digest, delete: true }, "invalid-package");
      yield* reject(
        { type: "edit", id, digest: advanced.digest, file: "SKILL.md", delete: true },
        "invalid-package",
      );
      const lowercaseDelete = yield* manager
        .edit({ type: "edit", id, digest: advanced.digest, file: "skill.md", delete: true })
        .pipe(Effect.result);
      expect(lowercaseDelete._tag).toBe("Failure");
      if (lowercaseDelete._tag === "Failure") {
        expect(lowercaseDelete.failure.reason).toBe("invalid-package");
        expect(lowercaseDelete.failure.diagnostics).toBe("SKILL.md cannot be deleted.");
      }
      yield* reject(
        { type: "edit", id, digest: advanced.digest, content: "x", oldText: "y", newText: "z" },
        "invalid-package",
      );
      yield* reject(
        { type: "edit", id, digest: advanced.digest, content: "x", replaceAll: true },
        "invalid-package",
      );
      yield* reject(
        { type: "edit", id, digest: advanced.digest, oldText: "Review" },
        "invalid-package",
      );
      yield* reject(
        { type: "edit", id, digest: advanced.digest, oldText: "", newText: "x" },
        "invalid-package",
      );
      yield* reject(
        { type: "edit", id, digest: advanced.digest, content: "a\u0000b" },
        "invalid-package",
      );
      yield* reject(
        { type: "edit", id, digest: advanced.digest, content: "x".repeat(300 * 1024) },
        "invalid-package",
      );
      yield* reject(
        { type: "edit", id, digest: advanced.digest, oldText: "absent", newText: "x" },
        "conflict",
      );
      yield* reject(
        {
          type: "edit",
          id,
          digest: advanced.digest,
          content: "---\nname: renamed\ndescription: Renamed\n---\n",
        },
        "invalid-package",
      );
      yield* reject(
        { type: "edit", id, digest: advanced.digest, content: "# no frontmatter\n" },
        "invalid-package",
      );
      yield* reject(
        { type: "edit", id, digest: advanced.digest, file: "blob.bin", oldText: "a", newText: "c" },
        "invalid-package",
      );
      yield* reject(
        {
          type: "edit",
          id,
          digest: advanced.digest,
          file: "non-utf8.txt",
          oldText: "a",
          newText: "b",
        },
        "invalid-package",
      );
      expect(Array.from(yield* fs.readFile(`${target}/review/non-utf8.txt`))).toEqual([
        0xff, 0xfe, 0x61,
      ]);
      yield* reject(
        { type: "edit", id: "missing-skill", digest: advanced.digest, content: "x" },
        "not-found",
      );
      expect(yield* fs.readFileString(`${target}/review/SKILL.md`)).toBe(kept);
      expect((yield* manager.snapshot).skills[0]?.status).toBe("ready");

      // A tampered active link never falls back to reading or writing storage.
      const outside = `${directory}/outside-skill`;
      yield* fs.makeDirectory(outside, { recursive: true });
      yield* fs.writeFileString(
        `${outside}/SKILL.md`,
        "---\nname: review\ndescription: Outside\n---\n",
      );
      const activeLink = `${stateDir}/skills/active/${id}`;
      yield* fs.remove(activeLink);
      yield* fs.symlink(outside, activeLink);
      const view = yield* manager.inspect({ type: "view", source: { id } }).pipe(Effect.result);
      expect(view._tag).toBe("Failure");
      if (view._tag === "Failure") expect(view.failure.reason).toBe("invalid-package");
      const edit = yield* manager
        .edit({ type: "edit", id, digest: advanced.digest, content: "x" })
        .pipe(Effect.result);
      expect(edit._tag).toBe("Failure");
      if (edit._tag === "Failure") expect(edit.failure.reason).toBe("invalid-package");
      expect(originalText).toContain("Review it.");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("never exposes edit bodies in snapshots while the edit is queued or running", () =>
    Effect.gen(function* () {
      const { fs, stateDir, manager, install, restartWithFileSystem } = yield* harness;
      yield* install;
      const skill = (yield* manager.snapshot).skills[0]!;
      const digest = skill.activeDigest!;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const temporary = `${stateDir}/skills/active/${skill.id}.next`;
      const blocked = yield* restartWithFileSystem({
        ...fs,
        symlink: (from, to) =>
          to === temporary
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(fs.symlink(from, to)),
              )
            : fs.symlink(from, to),
      });
      const edit = (body: string): SkillEditAction => ({
        type: "edit",
        id: skill.id,
        digest,
        content: `---\nname: review\ndescription: Edited\n---\n${body}\n`,
      });
      yield* blocked.mutate({
        type: "batch",
        operations: [edit("RUNNING-BODY-SECRET"), edit("QUEUED-BODY-SECRET")],
      });
      yield* Deferred.await(started);
      const snapshot = yield* blocked.snapshot;
      expect(
        snapshot.jobs?.filter((job) => job.input.type === "edit").map((job) => job.status),
      ).toEqual(["running", "queued"]);
      const jobs = JSON.stringify(snapshot.jobs);
      expect(jobs).not.toContain("RUNNING-BODY-SECRET");
      expect(jobs).not.toContain("QUEUED-BODY-SECRET");
      yield* Deferred.succeed(release, undefined);
      yield* blocked.drain;
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("rolls back a failed edit instead of leaving the skill pending", () =>
    Effect.gen(function* () {
      const { fs, stateDir, target, manager, install } = yield* harness;
      yield* install;
      const skill = (yield* manager.snapshot).skills[0]!;
      const digest = skill.activeDigest!;
      const activeLink = `${stateDir}/skills/active/${skill.id}`;
      const activeReal = yield* fs.realPath(activeLink);
      yield* fs.remove(activeLink);
      // A real directory inside managed storage cannot be atomically replaced by switchActive.
      yield* fs.copy(activeReal, activeLink);
      const result = yield* manager
        .edit({
          type: "edit",
          id: skill.id,
          digest,
          content: "---\nname: review\ndescription: Edited\n---\nEdited\n",
        })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") expect(result.failure.reason).toBe("conflict");
      const after = (yield* manager.snapshot).skills[0]!;
      expect(after.status).toBe("ready");
      expect(after.activeDigest).toBe(digest);
      expect(after.pendingActivation).toBeUndefined();
      expect((yield* manager.snapshot).lastFailureReason).toBe("conflict");
      expect(yield* fs.readFileString(`${target}/review/SKILL.md`)).toContain("Review it.");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("rejects oversized replacement text before it reaches job history", () =>
    Effect.gen(function* () {
      const { manager, install } = yield* harness;
      yield* install;
      const skill = (yield* manager.snapshot).skills[0]!;
      const jobsBefore = (yield* manager.snapshot).jobs?.length ?? 0;
      const oversized = "x".repeat(SkillPackages.MAX_SKILL_TEXT_FILE_BYTES + 1);
      for (const action of [
        {
          type: "edit" as const,
          id: skill.id,
          digest: skill.activeDigest!,
          oldText: oversized,
          newText: "y",
        },
        {
          type: "edit" as const,
          id: skill.id,
          digest: skill.activeDigest!,
          oldText: "Review it.",
          newText: oversized,
        },
      ]) {
        const result = yield* manager.edit(action).pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") expect(result.failure.reason).toBe("invalid-package");
      }
      expect((yield* manager.snapshot).jobs?.length ?? 0).toBe(jobsBefore);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("edits snapshot-only skills and applies edits queued inside a batch", () =>
    Effect.gen(function* () {
      const { fs, directory, source, manager } = yield* harness;
      const original = `${directory}/local-only`;
      yield* fs.copy(source, original);
      yield* fs.writeFileString(
        `${original}/SKILL.md`,
        "---\nname: local-only\ndescription: Local skill\n---\nsnapshot body\n",
      );
      const preview = yield* manager.inspect({ type: "adopt", path: `${original}/SKILL.md` });
      yield* manager.mutate({
        type: "adopt",
        path: `${original}/SKILL.md`,
        digest: preview.digest,
        mode: "takeover",
        targetIds: [],
      });
      yield* manager.drain;
      const adopted = (yield* manager.snapshot).skills[0]!;
      expect(adopted.snapshotOnly).toBe(true);
      yield* manager.mutate({ type: "check", id: adopted.id });
      yield* manager.drain;
      const missingSource = (yield* manager.snapshot).skills[0]!;
      expect(missingSource.failureReason).toBe("needs-source");

      const edited = yield* manager.edit({
        type: "edit",
        id: adopted.id,
        digest: missingSource.activeDigest!,
        oldText: "snapshot body",
        newText: "edited snapshot",
      });
      const view = yield* manager.inspect({ type: "view", source: { id: adopted.id } });
      expect(view.files.find((file) => file.path === "SKILL.md")?.after).toContain(
        "edited snapshot",
      );

      yield* manager.mutate({
        type: "batch",
        operations: [
          {
            type: "edit",
            id: adopted.id,
            digest: edited.digest,
            file: "extra.md",
            content: "batched\n",
          },
        ],
      });
      yield* manager.drain;
      const batched = (yield* manager.snapshot).skills[0]!;
      expect(batched.activeDigest).not.toBe(edited.digest);
      const batchView = yield* manager.inspect({ type: "view", source: { id: adopted.id } });
      expect(batchView.files.find((file) => file.path === "extra.md")?.after).toBe("batched\n");
      const editJobs = (yield* manager.snapshot).jobs?.filter((job) => job.input.type === "edit");
      expect(editJobs?.length).toBe(2);
      expect(
        editJobs?.every(
          (job) =>
            job.input.type === "edit" &&
            job.input.content === undefined &&
            job.input.oldText === undefined,
        ),
      ).toBe(true);
      expect(editJobs?.every((job) => job.status === "completed")).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("keeps rollback, upstream checks, unmanage and remove coherent after edits", () =>
    Effect.gen(function* () {
      const { fs, source, target, manager, install } = yield* harness;
      yield* install;
      const id = (yield* manager.snapshot).skills[0]!.id;
      const originalDigest = (yield* manager.snapshot).skills[0]!.activeDigest!;
      const originalText = yield* fs.readFileString(`${target}/review/SKILL.md`);
      const editedText = "---\nname: review\ndescription: Edited\n---\nLocal edit\n";
      const edited = yield* manager.edit({
        type: "edit",
        id,
        digest: originalDigest,
        content: editedText,
      });
      expect((yield* manager.snapshot).skills[0]?.policy).toBe("pinned");

      // A pinned local edit is not replaced by an upstream check.
      yield* manager.mutate({ type: "check", id });
      yield* manager.drain;
      const checked = (yield* manager.snapshot).skills[0]!;
      expect(checked.activeDigest).toBe(edited.digest);
      expect(checked.availableDigest).toBe(originalDigest);
      expect(checked.status).toBe("ready");
      expect(yield* fs.readFileString(`${target}/review/SKILL.md`)).toBe(editedText);

      yield* manager.mutate({ type: "rollback", id, digest: originalDigest });
      yield* manager.drain;
      expect((yield* manager.snapshot).skills[0]?.activeDigest).toBe(originalDigest);
      expect(yield* fs.readFileString(`${target}/review/SKILL.md`)).toBe(originalText);

      const again = yield* manager.edit({
        type: "edit",
        id,
        digest: originalDigest,
        content: editedText,
      });
      yield* manager.mutate({ type: "unmanage", id, restore: false });
      yield* manager.drain;
      expect((yield* manager.snapshot).skills).toEqual([]);
      expect(yield* fs.readFileString(`${target}/review/SKILL.md`)).toBe(editedText);
      expect(again.digest).toBeDefined();

      yield* fs.remove(`${target}/review`, { recursive: true });
      yield* install;
      const reinstalled = (yield* manager.snapshot).skills[0]!;
      yield* manager.edit({
        type: "edit",
        id: reinstalled.id,
        digest: reinstalled.activeDigest!,
        oldText: "Review it.",
        newText: "Removable.",
      });
      yield* manager.mutate({ type: "remove", id: reinstalled.id });
      yield* manager.drain;
      expect((yield* manager.snapshot).skills).toEqual([]);
      expect(yield* fs.exists(`${target}/review`)).toBe(false);
      // The original source is untouched by managed edits.
      expect(yield* fs.readFileString(`${source}/SKILL.md`)).toContain("Review it.");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("strips stale pendingActivation on edit so restart does not revert the edit", () =>
    Effect.gen(function* () {
      const { fs, target, manager, install, sql, restart } = yield* harness;
      yield* install;
      const skill = (yield* manager.snapshot).skills[0]!;
      const originalDigest = skill.activeDigest!;
      const originalWorkKey = skill.workKey!;
      const rows = yield* sql<{ readonly payload: string }>`SELECT payload FROM skill_catalog`;
      const catalog = JSON.parse(rows[0]!.payload);
      catalog.skills[0].pendingActivation = {
        digest: originalDigest,
        workKey: originalWorkKey,
      };
      catalog.skills[0].status = "failed";
      catalog.skills[0].failureReason = "interrupted";
      yield* sql`UPDATE skill_catalog SET payload = ${JSON.stringify(catalog)}`;

      const reloaded = yield* restart;
      const editedText = "---\nname: review\ndescription: Edited\n---\nKeep after restart\n";
      const edited = yield* reloaded.edit({
        type: "edit",
        id: skill.id,
        digest: originalDigest,
        content: editedText,
      });
      expect((yield* reloaded.snapshot).skills[0]?.pendingActivation).toBeUndefined();

      const afterRestart = yield* restart;
      yield* afterRestart.drain;
      expect((yield* afterRestart.snapshot).skills[0]?.activeDigest).toBe(edited.digest);
      expect(yield* fs.readFileString(`${target}/review/SKILL.md`)).toBe(editedText);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("validates edit actions inside mutate before queueing jobs", () =>
    Effect.gen(function* () {
      const { manager, install } = yield* harness;
      yield* install;
      const skill = (yield* manager.snapshot).skills[0]!;
      const jobsBefore = (yield* manager.snapshot).jobs?.length ?? 0;
      const failed = yield* manager
        .mutate({
          type: "batch",
          operations: [
            {
              type: "edit",
              id: skill.id,
              digest: skill.activeDigest!,
              file: "../escape.md",
              content: "bad",
            },
          ],
        })
        .pipe(Effect.result);
      expect(failed._tag).toBe("Failure");
      if (failed._tag === "Failure") expect(failed.failure.reason).toBe("invalid-package");
      expect((yield* manager.snapshot).jobs?.length ?? 0).toBe(jobsBefore);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "clears failureDiagnostics and choices on origin rebind while preserving target-disabled and unactivated failures",
    () =>
      Effect.gen(function* () {
        const { source, manager, install, sql, restart } = yield* harness;
        yield* install;
        const skill = (yield* manager.snapshot).skills[0]!;
        const setSkillFields = (patch: Record<string, unknown>) =>
          Effect.gen(function* () {
            const rows = yield* sql<{
              readonly payload: string;
            }>`SELECT payload FROM skill_catalog`;
            const catalog = JSON.parse(rows[0]!.payload);
            catalog.skills[0] = { ...catalog.skills[0], ...patch };
            yield* sql`UPDATE skill_catalog SET payload = ${JSON.stringify(catalog)}`;
          });

        // Origin failure with stale diagnostics & choices clears everything on rebind.
        yield* setSkillFields({
          status: "failed",
          failure: "Skill storage could not be accessed.",
          failureReason: "io",
          failureDiagnostics: "ENOENT: old path",
          choices: ["old-choice"],
        });
        let active = yield* restart;
        yield* active.mutate({
          type: "origin",
          id: skill.id,
          sourceId: "local",
          locator: source,
          skill: "",
        });
        yield* active.drain;
        let current = (yield* active.snapshot).skills[0]!;
        expect(current.status).toBe("ready");
        expect(current.failure).toBeNull();
        expect(current.failureReason).toBeNull();
        expect(current.failureDiagnostics).toBeNull();
        expect(current.choices).toEqual([]);

        // target-disabled is a usage-location failure and must remain failed on origin rebind.
        yield* setSkillFields({
          status: "failed",
          failure: "Selected target is disabled.",
          failureReason: "target-disabled",
        });
        active = yield* restart;
        yield* active.mutate({
          type: "origin",
          id: skill.id,
          sourceId: "local",
          locator: source,
          skill: "",
        });
        yield* active.drain;
        current = (yield* active.snapshot).skills[0]!;
        expect(current.status).toBe("failed");
        expect(current.failureReason).toBe("target-disabled");

        // An unactivated failed skill (activeDigest === null) must keep its failure details.
        yield* setSkillFields({
          activeDigest: null,
          status: "failed",
          failure: "Skill storage could not be accessed.",
          failureReason: "io",
        });
        active = yield* restart;
        yield* active.mutate({
          type: "origin",
          id: skill.id,
          sourceId: "local",
          locator: source,
          skill: "",
        });
        yield* active.drain;
        current = (yield* active.snapshot).skills[0]!;
        expect(current.status).toBe("failed");
        expect(current.failure).toBe("Skill storage could not be accessed.");
        expect(current.failureReason).toBe("io");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("skips redundant skill_catalog writes on restart for healthy active skills", () =>
    Effect.gen(function* () {
      const { fs, target, install, sql, restart } = yield* harness;
      yield* fs.makeDirectory(target, { recursive: true });
      yield* install;
      yield* sql`CREATE TABLE catalog_writes (n INTEGER)`;
      yield* sql`CREATE TRIGGER track_catalog_insert AFTER INSERT ON skill_catalog BEGIN INSERT INTO catalog_writes VALUES (1); END`;
      yield* sql`CREATE TRIGGER track_catalog_update AFTER UPDATE ON skill_catalog BEGIN INSERT INTO catalog_writes VALUES (1); END`;

      const restarted = yield* restart;
      yield* restarted.drain;

      const writes = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM catalog_writes
        `;
      expect(writes[0]?.count).toBe(0);
      expect((yield* restarted.snapshot).skills[0]).toMatchObject({
        status: "ready",
        policyOrigin: "default",
      });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "preserves backfilled legacy policyOrigin when recovering an interrupted fetching skill",
    () =>
      Effect.gen(function* () {
        const { fs, target, install, sql, restart } = yield* harness;
        yield* fs.makeDirectory(target, { recursive: true });
        yield* install;
        const rows = yield* sql<{ readonly payload: string }>`SELECT payload FROM skill_catalog`;
        const catalog = JSON.parse(rows[0]!.payload);
        delete catalog.skills[0].policyOrigin;
        catalog.skills[0].status = "fetching";
        yield* sql`UPDATE skill_catalog SET payload = ${JSON.stringify(catalog)}`;
        yield* sql`CREATE TABLE catalog_writes (n INTEGER)`;
        yield* sql`CREATE TRIGGER track_catalog_insert AFTER INSERT ON skill_catalog BEGIN INSERT INTO catalog_writes VALUES (1); END`;
        yield* sql`CREATE TRIGGER track_catalog_update AFTER UPDATE ON skill_catalog BEGIN INSERT INTO catalog_writes VALUES (1); END`;

        const restarted = yield* restart;
        yield* restarted.drain;

        const writes = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM catalog_writes
        `;
        expect(writes[0]?.count).toBe(1);
        expect((yield* restarted.snapshot).skills[0]).toMatchObject({
          status: "failed",
          failureReason: "interrupted",
          policyOrigin: "legacy",
        });
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "caches .t3-release.json capabilities in immutable versions without perturbing package digests",
    () =>
      Effect.gen(function* () {
        const { fs, stateDir, source, manager, packages } = yield* harness;
        yield* fs.makeDirectory(`${source}/scripts`, { recursive: true });
        yield* fs.makeDirectory(`${source}/references`, { recursive: true });
        yield* fs.writeFileString(
          `${source}/SKILL.md`,
          [
            "---",
            "name: review",
            "description: Capability rich skill",
            "hooks:",
            "  PreToolUse:",
            "    - matcher: Bash",
            "allowed-tools: Read, Bash(git:*)",
            "context: fork",
            "disable-model-invocation: true",
            "user-invocable: false",
            "---",
            "Review instructions.",
            "",
          ].join("\n"),
        );
        yield* fs.writeFileString(`${source}/scripts/check.sh`, "#!/bin/sh\necho ok\n");
        yield* fs.writeFileString(`${source}/references/guide.md`, "# Guide\n");

        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
        });
        yield* manager.drain;

        const synced = yield* manager.listSyncedState;
        expect(synced.definitions).toHaveLength(1);
        expect(synced.releases).toHaveLength(1);
        const def = synced.definitions[0]!;
        const release = synced.releases[0]!;
        expect(release.capabilities).toEqual({
          hasScripts: true,
          hasReferences: true,
          hasHooks: true,
          allowedTools: ["Read", "Bash(git:*)"],
          contextMode: "fork",
          disableModelInvocation: true,
          userInvocable: false,
          nativeFeaturesRequired: ["hooks", "allowed-tools", "context-fork"],
        });
        expect(release.fileCount).toBe(4);
        expect(release.totalBytes).toBeGreaterThan(0);

        const versionDir = `${stateDir}/skills/versions/${def.id}/${def.desiredRelease.value.digest}`;
        expect(yield* fs.exists(`${versionDir}/.t3-release.json`)).toBe(true);
        const reinspected = yield* packages.inspect(versionDir);
        expect(reinspected.digest).toBe(def.desiredRelease.value.digest);
        expect(reinspected.files.some((file) => file.path === ".t3-release.json")).toBe(false);

        // Repeated listSyncedState calls serve immutable releases from memory without re-reading disk.
        yield* fs.remove(`${versionDir}/.t3-release.json`);
        const cachedSynced = yield* manager.listSyncedState;
        expect(cachedSynced.releases).toEqual(synced.releases);
        expect(yield* fs.exists(`${versionDir}/.t3-release.json`)).toBe(false);

        // Removing and reinstalling the same digest invalidates cached metadata and keeps fresh
        // disk/memory metadata.
        const installedSkillId = (yield* manager.snapshot).skills[0]!.id;
        yield* manager.mutate({ type: "remove", id: installedSkillId });
        yield* manager.drain;
        yield* TestClock.adjust("1 hour");
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
        });
        yield* manager.drain;
        const reinstalledSynced = yield* manager.listSyncedState;
        expect(reinstalledSynced.releases).toHaveLength(1);
        const reinstalledRelease = reinstalledSynced.releases[0]!;
        expect(reinstalledRelease.createdAt).not.toBe(release.createdAt);
        expect(yield* fs.exists(versionDir)).toBe(false);
        const reinstalledVersionDir = `${stateDir}/skills/versions/${reinstalledRelease.skillId}/${reinstalledRelease.digest}`;
        const reinstalledCacheJson = yield* fs.readFileString(
          `${reinstalledVersionDir}/.t3-release.json`,
        );
        expect(JSON.parse(reinstalledCacheJson).createdAt).toBe(reinstalledRelease.createdAt);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "tracks manual vs upstream-auto changeKind, baseDigest, and monotonic HLC across updates without blocking on host.busy",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const { fs, source, manager, busy } = yield* harness;
        yield* Ref.set(busy, true);
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
          policy: "automatic",
        });
        yield* manager.drain;

        const firstSnapshot = yield* manager.snapshot;
        expect(firstSnapshot.skills[0]?.status).toBe("ready");
        const firstDef = (yield* manager.listSyncedState).definitions[0]!;
        const v1Digest = firstDef.desiredRelease.value.digest;
        expect(firstDef.desiredRelease.value.changeKind).toBe("manual");
        expect(firstDef.desiredRelease.value.baseDigest).toBeUndefined();

        // Scheduled automatic update while busy completes immediately for immutable-only skills.
        yield* fs.writeFileString(`${source}/script.sh`, "upstream-v2");
        yield* TestClock.adjust("1 day");
        yield* manager.tick;
        yield* manager.drain;

        const secondDef = (yield* manager.listSyncedState).definitions[0]!;
        const v2Digest = secondDef.desiredRelease.value.digest;
        expect(v2Digest).not.toBe(v1Digest);
        expect(secondDef.desiredRelease.value.changeKind).toBe("upstream-auto");
        expect(secondDef.desiredRelease.value.baseDigest).toBe(v1Digest);
        expect(secondDef.desiredRelease.clock.physicalMs).toBeGreaterThan(
          firstDef.desiredRelease.clock.physicalMs,
        );

        // Manual edit advances HLC, records baseDigest=v2Digest, changeKind=manual, and pins policy.
        const edited = yield* manager.edit({
          type: "edit",
          id: firstSnapshot.skills[0]!.id,
          digest: v2Digest,
          file: "script.sh",
          content: "manual-v3",
        });
        const thirdDef = (yield* manager.listSyncedState).definitions[0]!;
        expect(thirdDef.desiredRelease.value.digest).toBe(edited.digest);
        expect(thirdDef.desiredRelease.value.baseDigest).toBe(v2Digest);
        expect(thirdDef.desiredRelease.value.changeKind).toBe("manual");
        expect(thirdDef.meta.value.policy).toBe("pinned");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "exports atomic copies for external CLI, detects local-modified without mutating versions, and revokes on tag-scope narrowing",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const { fs, stateDir, source, target, manager, busy, refreshed } = yield* harness;
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
        });
        yield* manager.drain;

        const initial = yield* manager.listSyncedState;
        const def = initial.definitions[0]!;
        const v1Digest = def.desiredRelease.value.digest;

        // Pre-existing conflicting directory at target is backed up before atomic copy export.
        yield* fs.makeDirectory(`${target}/review`, { recursive: true });
        yield* fs.writeFileString(`${target}/review/legacy.txt`, "pre-existing");

        // Explicit external CLI export writes atomically without blocking on host.busy.
        yield* Ref.set(refreshed, []);
        yield* Ref.set(busy, true);
        const exported = yield* manager.setCliExport({
          skillId: def.id,
          targetId: "fixture",
          enabled: true,
        });
        expect((yield* Ref.get(refreshed)).map((entry) => entry.id)).toContain("fixture");
        expect(exported.cliExports).toHaveLength(1);
        expect(exported.cliExports[0]).toMatchObject({
          targetId: "fixture",
          entryName: "review",
          exportedDigest: v1Digest,
          status: "exported",
        });
        // Must be a real directory copy, never a symlink into immutable versions/.
        expect((yield* fs.lstat(`${target}/review`)).type).toBe("Directory");
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
        const backupEntries = yield* fs.readDirectory(
          `${stateDir}/skills/backups/cli-exports/${def.id}`,
        );
        expect(backupEntries).toHaveLength(1);
        expect(
          yield* fs.readFileString(
            `${stateDir}/skills/backups/cli-exports/${def.id}/${backupEntries[0]}/legacy.txt`,
          ),
        ).toBe("pre-existing");

        // Disabling and re-enabling CLI export also succeed while agents are active.
        const disabledWhileBusy = yield* manager.setCliExport({
          skillId: def.id,
          targetId: "fixture",
          enabled: false,
        });
        expect(disabledWhileBusy.cliExports[0]).toMatchObject({
          targetId: "fixture",
          entryName: "review",
          exportedDigest: null,
          status: "disabled",
        });
        expect(yield* fs.exists(`${target}/review`)).toBe(false);

        const reexportedWhileBusy = yield* manager.setCliExport({
          skillId: def.id,
          targetId: "fixture",
          enabled: true,
        });
        expect(reexportedWhileBusy.cliExports[0]).toMatchObject({
          targetId: "fixture",
          entryName: "review",
          exportedDigest: v1Digest,
          status: "exported",
        });
        expect((yield* fs.lstat(`${target}/review`)).type).toBe("Directory");
        yield* Ref.set(busy, false);

        // Editing the external copy detects local-modified while immutable versions/ remains pristine.
        yield* fs.writeFileString(`${target}/review/script.sh`, "user-local-edit");
        const detected = (yield* manager.listSyncedState).installations[0]!;
        expect(detected.status).toBe("local-modified");
        expect(detected.installedDigest).toBe(v1Digest);
        expect(detected.actualDigest).not.toBe(v1Digest);
        expect(
          yield* fs.readFileString(`${stateDir}/skills/versions/${def.id}/${v1Digest}/script.sh`),
        ).toBe("first");

        // Remote higher-HLC update must not overwrite local-modified edits.
        const remoteClock = {
          physicalMs: 1_700_000_010_000,
          logical: 0,
          environmentId: EnvironmentId.make("env-remote"),
        };
        const remoteDef: SkillDefinition = {
          ...def,
          desiredRelease: {
            value: {
              digest: "remote-v2-digest",
              baseDigest: v1Digest,
              changeKind: "upstream-auto",
              updatedByEnvironmentId: EnvironmentId.make("env-remote"),
            },
            clock: remoteClock,
          },
        };
        yield* manager.applyRemoteDefinitions({ definitions: [remoteDef] });
        const afterRemote = (yield* manager.listSyncedState).installations[0]!;
        expect(afterRemote.status).toBe("local-modified");
        expect(afterRemote.availableUpstreamDigest).toBe("remote-v2-digest");
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("user-local-edit");

        // Publishing local changes commits a new immutable version and pins policy.
        const published = yield* manager.resolveConflict({
          skillId: def.id,
          resolution: { mode: "publish-local" },
        });
        expect(published.installation.status).toBe("installed");
        expect(published.definition.meta.value.policy).toBe("pinned");
        expect(published.definition.desiredRelease.value.changeKind).toBe("manual");
        expect(published.definition.desiredRelease.value.baseDigest).toBe("remote-v2-digest");
        expect(
          yield* fs.readFileString(
            `${stateDir}/skills/versions/${def.id}/${published.installation.installedDigest}/script.sh`,
          ),
        ).toBe("user-local-edit");

        // Narrowing scope.tags automatically removes the external copy and marks skipped-tag-scoped.
        const narrowed = yield* manager.updateSkillPolicyOrScope({
          skillId: def.id,
          scope: {
            environments: def.scope.value.environments,
            tags: { mode: "selected", ids: [TagId.make("tag-dcim")] },
          },
        });
        expect(yield* fs.exists(`${target}/review`)).toBe(false);
        expect(narrowed.installation?.cliExports[0]).toMatchObject({
          targetId: "fixture",
          exportedDigest: null,
          status: "skipped-tag-scoped",
        });

        // Re-enabling export while tag-scoped refuses to materialize external files.
        const skipped = yield* manager.setCliExport({
          skillId: def.id,
          targetId: "fixture",
          enabled: true,
        });
        expect(skipped.cliExports[0]?.status).toBe("skipped-tag-scoped");
        expect(yield* fs.exists(`${target}/review`)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "supports version archive export/import, bounded package file reads, syncSummary, and revocation backups",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const { fs, stateDir, source, target, manager } = yield* harness;
        yield* fs.makeDirectory(`${source}/references`, { recursive: true });
        yield* fs.writeFileString(
          `${source}/references/long.md`,
          "line-1\nline-2\nline-3\nline-4\n",
        );
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
        });
        yield* manager.drain;

        const summary = yield* manager.syncSummary;
        expect(summary).toHaveLength(1);
        const { skillId, desiredDigest } = summary[0]!;

        // Export and re-import archive under a distinct SkillId that has an active in-scope definition.
        const archive = yield* manager.exportVersionArchive({ skillId, digest: desiredDigest });
        expect(archive.manifest.fileCount).toBe(3);
        const importedSkillId = SkillId.make("imported-copy");
        const unknownImport = yield* manager
          .importVersionArchive({
            skillId: importedSkillId,
            digest: desiredDigest,
            files: archive.files.map((file) => ({
              path: file.path,
              contentsBase64: file.contentsBase64,
              mode: file.mode,
            })),
          })
          .pipe(Effect.result);
        expect(unknownImport._tag).toBe("Failure");
        if (unknownImport._tag === "Failure")
          expect(unknownImport.failure.reason).toBe("not-found");
        expect(yield* fs.exists(`${stateDir}/skills/versions/${importedSkillId}`)).toBe(false);

        const baseSyncedDef = (yield* manager.listSyncedState).definitions[0]!;
        yield* manager.applyRemoteDefinitions({
          definitions: [
            {
              ...baseSyncedDef,
              id: importedSkillId,
              scope: {
                ...baseSyncedDef.scope,
                value: { environments: { mode: "all" }, tags: { mode: "all" } },
              },
              propagation: {
                ...baseSyncedDef.propagation,
                value: { mode: "trusted-all" },
              },
            },
          ],
        });
        const imported = yield* manager.importVersionArchive({
          skillId: importedSkillId,
          digest: desiredDigest,
          files: archive.files.map((file) => ({
            path: file.path,
            contentsBase64: file.contentsBase64,
            mode: file.mode,
          })),
        });
        expect(imported.release.digest).toBe(desiredDigest);
        expect(yield* fs.exists(`${imported.directory}/.t3-release.json`)).toBe(true);

        // Digest mismatch on import is rejected cleanly for an existing definition.
        const badImport = yield* manager
          .importVersionArchive({
            skillId: importedSkillId,
            digest: "wrong-digest",
            files: archive.files.map((file) => ({
              path: file.path,
              contentsBase64: file.contentsBase64,
              mode: file.mode,
            })),
          })
          .pipe(Effect.result);
        expect(badImport._tag).toBe("Failure");
        if (badImport._tag === "Failure") expect(badImport.failure.reason).toBe("invalid-package");
        expect(
          yield* fs.exists(`${stateDir}/skills/versions/${importedSkillId}/wrong-digest`),
        ).toBe(false);

        // readPackageFile enforces path safety and line/byte caps.
        const slice = yield* manager.readPackageFile({
          skillId: importedSkillId,
          digest: desiredDigest,
          file: "references/long.md",
          startLine: 2,
          maxLines: 2,
          maxBytes: 10,
        });
        expect(slice.truncated).toBe(true);
        expect(new TextEncoder().encode(slice.text).length).toBeLessThanOrEqual(10);
        expect(slice.files).toContain("references/long.md");

        const traversal = yield* manager
          .readPackageFile({ skillId, file: "../escape.md" })
          .pipe(Effect.result);
        expect(traversal._tag).toBe("Failure");
        if (traversal._tag === "Failure") expect(traversal.failure.reason).toBe("invalid-package");

        const reserved = yield* manager
          .readPackageFile({ skillId, file: ".t3-release.json" })
          .pipe(Effect.result);
        expect(reserved._tag).toBe("Failure");
        if (reserved._tag === "Failure") expect(reserved.failure.reason).toBe("invalid-package");

        // Revocation backs up uncommitted local edits before deleting synced metadata and export.
        yield* manager.setCliExport({ skillId, targetId: "fixture", enabled: true });
        yield* fs.writeFileString(`${target}/review/script.sh`, "unsaved-local-work");
        const revocationResult = yield* manager.applyRemoteDefinitions({
          definitions: [],
          revocations: [
            {
              skillId,
              clock: {
                physicalMs: 1_700_000_020_000,
                logical: 0,
                environmentId: EnvironmentId.make("env-remote"),
              },
              revokedAt: IsoDateTime.make("2026-01-01T00:01:00.000Z"),
            },
          ],
        });
        expect(revocationResult.revokedSkillIds).toEqual([skillId]);
        expect(yield* fs.exists(`${target}/review`)).toBe(false);
        expect((yield* manager.syncSummary).map((entry) => entry.skillId)).toEqual([
          importedSkillId,
        ]);
        const revokedBackups = yield* fs.readDirectory(
          `${stateDir}/skills/backups/revoked/${skillId}`,
        );
        expect(revokedBackups).toHaveLength(1);
        expect(
          yield* fs.readFileString(
            `${stateDir}/skills/backups/revoked/${skillId}/${revokedBackups[0]}/script.sh`,
          ),
        ).toBe("unsaved-local-work");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "cleans revoked version directories immediately or after lease release and never resurrects after restart (B1 & M1)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const { fs, stateDir, source, target, manager, projectionRegistry, syncStore, restart } =
          yield* harness;
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
        });
        yield* manager.drain;

        const initial = yield* manager.listSyncedState;
        const def = initial.definitions[0]!;
        const v1Digest = def.desiredRelease.value.digest;
        const propClock = def.propagation.clock;

        // Advance meta.clock past T2 so propagation.clock (T1) < revocation.clock (T2) < meta.clock (T3).
        yield* TestClock.adjust("10 seconds");
        const metaUpdated = yield* manager.updateSkillPolicyOrScope({
          skillId: def.id,
          description: "Meta updated after propagation",
        });
        expect(metaUpdated.definition.meta.clock.physicalMs).toBeGreaterThan(propClock.physicalMs);

        // Stale revocation older than propagation.clock must be ignored.
        const staleRevocation = yield* manager.applyRemoteDefinitions({
          definitions: [],
          revocations: [
            {
              skillId: def.id,
              clock: {
                physicalMs: propClock.physicalMs - 1_000,
                logical: 0,
                environmentId: EnvironmentId.make("env-remote"),
              },
              revokedAt: IsoDateTime.make("2026-01-01T00:00:01.000Z"),
            },
          ],
        });
        expect(staleRevocation.revokedSkillIds).toEqual([]);
        expect(yield* manager.syncSummary).toHaveLength(1);

        // Hold an active lease on v1 while also creating a second unleased version directory.
        yield* fs.makeDirectory(`${stateDir}/skills/versions/${def.id}/unleased-extra`, {
          recursive: true,
        });
        yield* fs.writeFileString(
          `${stateDir}/skills/versions/${def.id}/unleased-extra/SKILL.md`,
          "---\nname: review\ndescription: extra\n---\n",
        );
        const leaseScope = yield* Scope.make();
        yield* projectionRegistry
          .leaseCodexVersionRoots([{ skillId: def.id, digest: v1Digest }])
          .pipe(Scope.provide(leaseScope));

        // Revocation with T1 < clock < meta.clock must succeed (M1).
        const revocationResult = yield* manager.applyRemoteDefinitions({
          definitions: [],
          revocations: [
            {
              skillId: def.id,
              clock: {
                physicalMs: propClock.physicalMs + 5_000,
                logical: 0,
                environmentId: EnvironmentId.make("env-remote"),
              },
              revokedAt: IsoDateTime.make("2026-01-01T00:00:05.000Z"),
            },
          ],
        });
        expect(revocationResult.revokedSkillIds).toEqual([def.id]);
        expect(yield* manager.syncSummary).toEqual([]);
        expect((yield* manager.snapshot).skills).toEqual([]);
        expect(yield* fs.exists(`${stateDir}/skills/baselines/${def.id}`)).toBe(false);
        expect(yield* fs.exists(`${stateDir}/skills/working/${def.id}`)).toBe(false);
        // Unleased digest is pruned immediately; leased digest is retained and queued for GC.
        expect(yield* fs.exists(`${stateDir}/skills/versions/${def.id}/unleased-extra`)).toBe(
          false,
        );
        expect(yield* fs.exists(`${stateDir}/skills/versions/${def.id}/${v1Digest}`)).toBe(true);
        expect(yield* syncStore.listRevokedCleanupSkillIds).toEqual([def.id]);

        // Tick while leased must keep the leased digest and keep cleanup queued.
        yield* manager.tick;
        expect(yield* fs.exists(`${stateDir}/skills/versions/${def.id}/${v1Digest}`)).toBe(true);
        expect(yield* syncStore.listRevokedCleanupSkillIds).toEqual([def.id]);

        // Release lease and tick: GC removes the revoked version directory and clears the marker.
        yield* Scope.close(leaseScope, Exit.void);
        yield* manager.tick;
        expect(yield* fs.exists(`${stateDir}/skills/versions/${def.id}`)).toBe(false);
        expect(yield* syncStore.listRevokedCleanupSkillIds).toEqual([]);

        // Restarting SkillManager must not resurrect the revoked skill from skill_catalog.
        const restarted = yield* restart;
        yield* restarted.drain;
        expect(yield* restarted.syncSummary).toEqual([]);
        expect((yield* restarted.snapshot).skills).toEqual([]);
        expect(yield* fs.exists(`${target}/review`)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "records version-conflict on the LWW winner side and preserves it across unrelated meta updates (M2)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const { source, manager } = yield* harness;
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
        });
        yield* manager.drain;

        const baseSkill = (yield* manager.snapshot).skills[0]!;
        const v1Def = (yield* manager.listSyncedState).definitions[0]!;
        const v1Digest = v1Def.desiredRelease.value.digest;

        // Local manual edit at T2 wins LWW over a concurrent remote manual edit at T1 < T2.
        yield* TestClock.adjust("20 seconds");
        const localEdit = yield* manager.edit({
          type: "edit",
          id: baseSkill.id,
          digest: v1Digest,
          file: "script.sh",
          content: "local-winner",
        });
        const localV2Def = (yield* manager.listSyncedState).definitions[0]!;
        expect(localV2Def.desiredRelease.value.digest).toBe(localEdit.digest);

        const loserClock = {
          physicalMs: localV2Def.desiredRelease.clock.physicalMs - 10_000,
          logical: 0,
          environmentId: EnvironmentId.make("env-remote"),
        };
        const remoteConcurrentDef: SkillDefinition = {
          ...localV2Def,
          desiredRelease: {
            value: {
              digest: "remote-loser-digest",
              baseDigest: v1Digest,
              changeKind: "manual",
              updatedByEnvironmentId: EnvironmentId.make("env-remote"),
            },
            clock: loserClock,
          },
        };

        const conflictResult = yield* manager.applyRemoteDefinitions({
          definitions: [remoteConcurrentDef],
        });
        // Local definition won every field so changed is empty, yet conflict must still persist.
        expect(conflictResult.changed).toEqual([]);
        expect(conflictResult.conflicts).toEqual([
          {
            skillId: localV2Def.id,
            winnerDigest: localEdit.digest,
            loserDigest: "remote-loser-digest",
          },
        ]);
        const conflictedInst = (yield* manager.listSyncedState).installations[0]!;
        expect(conflictedInst.status).toBe("version-conflict");
        expect(conflictedInst.conflictDigests).toEqual([localEdit.digest, "remote-loser-digest"]);

        // Subsequent unrelated meta update must not silently reset version-conflict back to installed.
        const metaOnlyRemoteDef: SkillDefinition = {
          ...localV2Def,
          meta: {
            value: {
              ...localV2Def.meta.value,
              description: "Unrelated metadata tweak",
            },
            clock: {
              physicalMs: localV2Def.desiredRelease.clock.physicalMs + 5_000,
              logical: 0,
              environmentId: EnvironmentId.make("env-remote"),
            },
          },
        };
        yield* manager.applyRemoteDefinitions({ definitions: [metaOnlyRemoteDef] });
        const afterMeta = (yield* manager.listSyncedState).installations[0]!;
        expect(afterMeta.status).toBe("version-conflict");
        expect(afterMeta.conflictDigests).toEqual([localEdit.digest, "remote-loser-digest"]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "never touches unowned or conflicting external directories when disabling CLI exports (M6 & Minor 2)",
    () =>
      Effect.gen(function* () {
        const { fs, directory, stateDir, source, target, manager } = yield* harness;
        const sourceB = `${directory}/source-b`;
        yield* fs.makeDirectory(sourceB, { recursive: true });
        yield* fs.writeFileString(
          `${sourceB}/SKILL.md`,
          "---\nname: review\ndescription: Second review skill\n---\nSecond.\n",
        );

        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
        });
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: sourceB,
          skill: "",
          targetIds: [],
        });
        yield* manager.drain;

        const defs = (yield* manager.listSyncedState).definitions;
        const skillA = defs.find((d) => d.meta.value.source.locator === source)!;
        const skillB = defs.find((d) => d.meta.value.source.locator === sourceB)!;

        // Unrelated user directory at target/review before any export exists.
        yield* fs.makeDirectory(`${target}/review`, { recursive: true });
        yield* fs.writeFileString(`${target}/review/user.txt`, "keep-me");

        // Disabling an unexported target must not touch or back up the unrelated directory.
        const disabledUnowned = yield* manager.setCliExport({
          skillId: skillA.id,
          targetId: "fixture",
          enabled: false,
        });
        expect(disabledUnowned.cliExports[0]?.status).toBe("disabled");
        expect(yield* fs.readFileString(`${target}/review/user.txt`)).toBe("keep-me");
        expect(yield* fs.exists(`${stateDir}/skills/backups/cli-exports/${skillA.id}`)).toBe(false);

        // Skill A exports to target/review; active copy export must be excluded from discovery (Minor 2).
        const exportedA = yield* manager.setCliExport({
          skillId: skillA.id,
          targetId: "fixture",
          enabled: true,
        });
        expect(exportedA.cliExports[0]?.status).toBe("exported");
        expect((yield* manager.snapshot).discovered.some((entry) => entry.name === "review")).toBe(
          false,
        );

        // Skill B attempts export to the same path -> conflict; disabling B must leave A's export untouched.
        const conflictB = yield* manager.setCliExport({
          skillId: skillB.id,
          targetId: "fixture",
          enabled: true,
        });
        expect(conflictB.cliExports[0]?.status).toBe("conflict");

        const disabledConflictB = yield* manager.setCliExport({
          skillId: skillB.id,
          targetId: "fixture",
          enabled: false,
        });
        expect(disabledConflictB.cliExports[0]?.status).toBe("disabled");
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
        expect(yield* fs.exists(`${stateDir}/skills/backups/cli-exports/${skillB.id}`)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "recovers from reverted local edits, keeps not-in-scope stable, and handles accept-remote, save-as-copy, and rollback cleanly (M7)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const { fs, stateDir, source, target, manager } = yield* harness;
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
        });
        yield* manager.drain;

        const def = (yield* manager.listSyncedState).definitions[0]!;
        const v1Digest = def.desiredRelease.value.digest;
        yield* manager.setCliExport({ skillId: def.id, targetId: "fixture", enabled: true });

        // Edit external copy -> local-modified, then revert -> recovers cleanly to installed.
        yield* fs.writeFileString(`${target}/review/script.sh`, "temp-edit");
        const modified = (yield* manager.listSyncedState).installations[0]!;
        expect(modified.status).toBe("local-modified");
        expect(modified.actualDigest).not.toBe(v1Digest);

        yield* fs.writeFileString(`${target}/review/script.sh`, "first");
        const recovered = (yield* manager.listSyncedState).installations[0]!;
        expect(recovered.status).toBe("installed");
        expect(recovered.actualDigest).toBe(v1Digest);

        // Moving a local-modified skill out of scope must stay not-in-scope on subsequent reads.
        yield* fs.writeFileString(`${target}/review/script.sh`, "out-of-scope-edit");
        expect((yield* manager.listSyncedState).installations[0]?.status).toBe("local-modified");
        const outOfScope = yield* manager.updateSkillPolicyOrScope({
          skillId: def.id,
          scope: {
            environments: { mode: "selected", ids: [EnvironmentId.make("env-other")] },
            tags: { mode: "all" },
          },
        });
        expect(outOfScope.installation?.status).toBe("not-in-scope");
        expect(outOfScope.installation?.actualDigest).toBe(v1Digest);
        expect((yield* manager.listSyncedState).installations[0]?.status).toBe("not-in-scope");

        // Bring back in scope, export again, edit externally, then receive an unfetched remote digest.
        yield* manager.updateSkillPolicyOrScope({
          skillId: def.id,
          scope: {
            environments: { mode: "all" },
            tags: { mode: "all" },
          },
        });
        yield* manager.setCliExport({ skillId: def.id, targetId: "fixture", enabled: true });
        yield* fs.writeFileString(`${target}/review/script.sh`, "unsynced-edit");
        expect((yield* manager.listSyncedState).installations[0]?.status).toBe("local-modified");

        const latestDef = (yield* manager.listSyncedState).definitions[0]!;
        const remoteUnfetchedDef: SkillDefinition = {
          ...latestDef,
          desiredRelease: {
            value: {
              digest: "remote-unfetched-v2",
              baseDigest: v1Digest,
              changeKind: "manual",
              updatedByEnvironmentId: EnvironmentId.make("env-remote"),
            },
            clock: {
              physicalMs: latestDef.desiredRelease.clock.physicalMs + 10_000,
              logical: 0,
              environmentId: EnvironmentId.make("env-remote"),
            },
          },
        };
        yield* manager.applyRemoteDefinitions({ definitions: [remoteUnfetchedDef] });
        expect((yield* manager.listSyncedState).installations[0]?.status).toBe("local-modified");

        // accept-remote when remote package is not yet on disk must not bounce back to local-modified.
        const accepted = yield* manager.resolveConflict({
          skillId: def.id,
          resolution: { mode: "accept-remote" },
        });
        expect(accepted.installation.status).toBe("waiting-transfer");
        expect(accepted.installation.actualDigest).toBe(v1Digest);
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
        expect((yield* manager.listSyncedState).installations[0]?.status).toBe("waiting-transfer");

        // save-as-copy preserves local edits as a new local-only skill and does not bounce original back.
        yield* fs.writeFileString(`${target}/review/script.sh`, "forked-copy-edit");
        expect((yield* manager.listSyncedState).installations[0]?.status).toBe("local-modified");
        const savedCopy = yield* manager.resolveConflict({
          skillId: def.id,
          resolution: { mode: "save-as-copy", newName: "review-copy" },
        });
        expect(savedCopy.copiedSkillId).toBeDefined();
        expect(savedCopy.installation.status).toBe("waiting-transfer");
        expect(
          (yield* manager.listSyncedState).installations.find((i) => i.skillId === def.id)?.status,
        ).toBe("waiting-transfer");
        const copiedState = yield* manager.listSyncedState;
        const copiedDef = copiedState.definitions.find((d) => d.id === savedCopy.copiedSkillId)!;
        expect(copiedDef.meta.value.name).toBe("review-copy");
        expect(
          yield* fs.readFileString(
            `${stateDir}/skills/versions/${copiedDef.id}/${copiedDef.desiredRelease.value.digest}/script.sh`,
          ),
        ).toBe("forked-copy-edit");

        // Publish a second version then rollback to v1 via resolveConflict.
        yield* fs.writeFileString(`${target}/review/script.sh`, "published-v2");
        const published = yield* manager.resolveConflict({
          skillId: def.id,
          resolution: { mode: "publish-local" },
        });
        expect(published.installation.installedDigest).not.toBe(v1Digest);
        const rolledBack = yield* manager.resolveConflict({
          skillId: def.id,
          resolution: { mode: "rollback", digest: v1Digest },
        });
        expect(rolledBack.definition.desiredRelease.value.digest).toBe(v1Digest);
        expect(rolledBack.definition.meta.value.policy).toBe("pinned");
        expect(rolledBack.installation.status).toBe("installed");
        expect(rolledBack.installation.installedDigest).toBe(v1Digest);
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");

        // accept-remote when desired digest already exists locally restores active CLI copy and marks installed.
        yield* fs.writeFileString(`${target}/review/script.sh`, "dirty-before-accept");
        expect(
          (yield* manager.listSyncedState).installations.find((i) => i.skillId === def.id)?.status,
        ).toBe("local-modified");
        const acceptedLocal = yield* manager.resolveConflict({
          skillId: def.id,
          resolution: { mode: "accept-remote" },
        });
        expect(acceptedLocal.installation.status).toBe("installed");
        expect(acceptedLocal.installation.installedDigest).toBe(v1Digest);
        expect(acceptedLocal.installation.actualDigest).toBe(v1Digest);
        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("first");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "tombstones local-only definitions and removes this environment from shared scopes on unmanage (M8)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const { fs, directory, source, manager } = yield* harness;
        const sourceShared = `${directory}/source-shared`;
        yield* fs.makeDirectory(sourceShared, { recursive: true });
        yield* fs.writeFileString(
          `${sourceShared}/SKILL.md`,
          "---\nname: shared-skill\ndescription: Shared skill\n---\nShared.\n",
        );

        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
        });
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: sourceShared,
          skill: "",
          targetIds: [],
        });
        yield* manager.drain;

        const snap = yield* manager.snapshot;
        const localSkill = snap.skills.find((s) => s.name === "review")!;
        const sharedSkill = snap.skills.find((s) => s.name === "shared-skill")!;
        const localSkillId = SkillSyncStore.legacySkillIdToSkillId(localSkill.id);
        const sharedSkillId = SkillSyncStore.legacySkillIdToSkillId(sharedSkill.id);
        const remoteEnv = EnvironmentId.make("env-remote");

        // Promote sharedSkill to trusted-all across [local, env-remote].
        const localEnv = (yield* manager.listSyncedState).environmentId;
        yield* manager.updateSkillPolicyOrScope({
          skillId: sharedSkillId,
          propagation: { mode: "trusted-all" },
          scope: {
            environments: { mode: "selected", ids: [localEnv, remoteEnv] },
            tags: { mode: "all" },
          },
        });

        yield* manager.mutate({ type: "unmanage", id: localSkill.id, restore: false });
        yield* manager.mutate({ type: "unmanage", id: sharedSkill.id, restore: false });
        yield* manager.drain;

        const after = yield* manager.listSyncedState;
        const localDefAfter = after.definitions.find((d) => d.id === localSkillId)!;
        const sharedDefAfter = after.definitions.find((d) => d.id === sharedSkillId)!;
        expect(localDefAfter.deleted.value).not.toBeNull();
        expect(after.installations.find((i) => i.skillId === localSkillId)).toBeUndefined();

        expect(sharedDefAfter.deleted.value).toBeNull();
        expect(sharedDefAfter.scope.value.environments).toEqual({
          mode: "selected",
          ids: [remoteEnv],
        });
        expect(after.installations.find((i) => i.skillId === sharedSkillId)).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "enforces safe path segments, propagation gates, and CLI export local-change protection on auto-update (Minor 1, 3, 4)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const { fs, source, target, manager } = yield* harness;
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
          policy: "automatic",
        });
        yield* manager.drain;

        const def = (yield* manager.listSyncedState).definitions[0]!;
        const v1Digest = def.desiredRelease.value.digest;

        // Minor 1: unsafe skillId/digest segments rejected consistently.
        const invalidCalls = [
          manager
            .exportVersionArchive({ skillId: def.id, digest: "../escape" })
            .pipe(Effect.asVoid),
          manager.readPackageFile({ skillId: def.id, digest: "../escape" }).pipe(Effect.asVoid),
          manager
            .resolveConflict({
              skillId: def.id,
              resolution: { mode: "accept-remote", digest: "../escape" },
            })
            .pipe(Effect.asVoid),
          manager
            .resolveConflict({
              skillId: def.id,
              resolution: { mode: "rollback", digest: "../escape" },
            })
            .pipe(Effect.asVoid),
        ];
        for (const call of invalidCalls) {
          const result = yield* Effect.result(call);
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure") expect(result.failure.reason).toBe("invalid-package");
        }

        // Minor 4: external CLI export edit blocks scheduled automatic update instead of overwriting.
        yield* manager.setCliExport({ skillId: def.id, targetId: "fixture", enabled: true });
        yield* fs.writeFileString(`${target}/review/script.sh`, "user-edited-external");
        yield* fs.writeFileString(`${source}/script.sh`, "upstream-v2");
        yield* TestClock.adjust("1 day");
        yield* manager.tick;
        yield* manager.drain;

        expect(yield* fs.readFileString(`${target}/review/script.sh`)).toBe("user-edited-external");
        const afterAuto = (yield* manager.listSyncedState).installations[0]!;
        expect(afterAuto.status).toBe("local-modified");
        expect(afterAuto.installedDigest).toBe(v1Digest);
        expect(afterAuto.availableUpstreamDigest).not.toBeNull();

        // Minor 3: propagation policy excluding this environment disables local activation and CLI export.
        const denied = yield* manager.updateSkillPolicyOrScope({
          skillId: def.id,
          propagation: {
            mode: "selected-environments",
            environmentIds: [EnvironmentId.make("env-other")],
          },
          scope: {
            environments: { mode: "all" },
            tags: { mode: "all" },
          },
        });
        expect(denied.installation?.status).toBe("not-in-scope");
        const blockedExport = yield* manager
          .setCliExport({ skillId: def.id, targetId: "fixture", enabled: true })
          .pipe(Effect.result);
        expect(blockedExport._tag).toBe("Failure");
        if (blockedExport._tag === "Failure") expect(blockedExport.failure.reason).toBe("conflict");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "preserves version-conflict across remote scope round-trip, keeps unmanaged trusted-all opted out, and clears historical-digest local edits",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const { fs, source, target, manager } = yield* harness;
        const v1Script = "first";
        const v2Script = "second";

        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
          policy: "manual",
        });
        yield* manager.drain;

        const baseDef = (yield* manager.listSyncedState).definitions[0]!;
        const peerEnv = EnvironmentId.make("env-peer");
        const v1Digest = baseDef.desiredRelease.value.digest;

        yield* manager.updateSkillPolicyOrScope({
          skillId: baseDef.id,
          propagation: { mode: "trusted-all" },
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
        });

        // Upgrade to v2 so v1 remains in localVersions, then test Minor M7 (external edit == v1 -> revert to v2).
        yield* fs.writeFileString(`${source}/script.sh`, v2Script);
        yield* manager.mutate({ type: "update", id: baseDef.id });
        yield* manager.drain;
        const v2Def = (yield* manager.listSyncedState).definitions[0]!;
        const v2Digest = v2Def.desiredRelease.value.digest;
        expect(v2Digest).not.toBe(v1Digest);

        yield* manager.setCliExport({ skillId: baseDef.id, targetId: "fixture", enabled: true });
        yield* fs.writeFileString(`${target}/review/script.sh`, v1Script);
        const modifiedState = (yield* manager.listSyncedState).installations[0]!;
        expect(modifiedState.status).toBe("local-modified");
        expect(modifiedState.actualDigest).toBe(v1Digest);

        yield* fs.writeFileString(`${target}/review/script.sh`, v2Script);
        const revertedState = (yield* manager.listSyncedState).installations[0]!;
        expect(revertedState.status).toBe("installed");
        expect(revertedState.actualDigest).toBe(v2Digest);

        // Major #2: create version-conflict, temporarily move out of scope remotely, then move back in scope.
        const conflictingRemote: SkillDefinition = {
          ...v2Def,
          desiredRelease: {
            value: {
              digest: "digest-peer-divergent",
              baseDigest: v1Digest,
              changeKind: "manual",
              updatedByEnvironmentId: peerEnv,
            },
            clock: {
              physicalMs: v2Def.desiredRelease.clock.physicalMs + 1000,
              logical: 0,
              environmentId: peerEnv,
            },
          },
        };
        yield* manager.applyRemoteDefinitions({ definitions: [conflictingRemote] });
        expect((yield* manager.listSyncedState).installations[0]?.status).toBe("version-conflict");

        const latestDef = (yield* manager.listSyncedState).definitions[0]!;
        const outOfScopeRemote: SkillDefinition = {
          ...latestDef,
          scope: {
            value: {
              environments: { mode: "selected", ids: [peerEnv] },
              tags: { mode: "all" },
            },
            clock: {
              physicalMs: latestDef.scope.clock.physicalMs + 2000,
              logical: 0,
              environmentId: peerEnv,
            },
          },
        };
        yield* manager.applyRemoteDefinitions({ definitions: [outOfScopeRemote] });
        expect((yield* manager.listSyncedState).installations[0]?.status).toBe("not-in-scope");

        const backInScopeRemote: SkillDefinition = {
          ...outOfScopeRemote,
          scope: {
            value: {
              environments: { mode: "all" },
              tags: { mode: "all" },
            },
            clock: {
              physicalMs: outOfScopeRemote.scope.clock.physicalMs + 1000,
              logical: 0,
              environmentId: peerEnv,
            },
          },
        };
        yield* manager.applyRemoteDefinitions({ definitions: [backInScopeRemote] });
        expect((yield* manager.listSyncedState).installations[0]?.status).toBe("version-conflict");

        // Major #3: unmanage trusted-all + all skill stays metadata-only across remote metadata updates.
        yield* manager.resolveConflict({
          skillId: baseDef.id,
          resolution: { mode: "rollback", digest: v2Digest },
        });
        yield* manager.mutate({ type: "unmanage", id: baseDef.id, restore: false });
        yield* manager.drain;
        expect((yield* manager.listSyncedState).installations[0]?.status).toBe("metadata-only");

        const afterUnmanageDef = (yield* manager.listSyncedState).definitions[0]!;
        const remoteMetaBump: SkillDefinition = {
          ...afterUnmanageDef,
          meta: {
            value: {
              ...afterUnmanageDef.meta.value,
              description: "updated remotely after local unmanage",
            },
            clock: {
              physicalMs: afterUnmanageDef.meta.clock.physicalMs + 5000,
              logical: 0,
              environmentId: peerEnv,
            },
          },
        };
        yield* manager.applyRemoteDefinitions({ definitions: [remoteMetaBump] });
        const afterRemoteSync = (yield* manager.listSyncedState).installations[0]!;
        expect(afterRemoteSync.status).toBe("metadata-only");
        expect(afterRemoteSync.installedDigest).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "revokes legacy bindings on tag-scope narrowing and remote deletion tombstones without rebuilding after refresh or restart (B2)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const { fs, directory, stateDir, source, target, manager, restart } = yield* harness;
        const sourceToDelete = `${directory}/source-to-delete`;
        yield* fs.makeDirectory(sourceToDelete, { recursive: true });
        yield* fs.writeFileString(
          `${sourceToDelete}/SKILL.md`,
          "---\nname: remote-del\ndescription: Remote deleted skill\n---\nInitial.\n",
        );

        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: ["fixture"],
          bindingScope: "all",
        });
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: sourceToDelete,
          skill: "",
          targetIds: ["fixture"],
        });
        yield* manager.drain;

        const snapBefore = yield* manager.snapshot;
        const reviewSkill = snapBefore.skills.find((s) => s.name === "review")!;
        const remoteDelSkill = snapBefore.skills.find((s) => s.name === "remote-del")!;
        const reviewId = SkillSyncStore.legacySkillIdToSkillId(reviewSkill.id);
        const remoteDelId = SkillSyncStore.legacySkillIdToSkillId(remoteDelSkill.id);

        // Active legacy bindings are mirrored in synced installation cliExports and present on disk.
        expect(yield* fs.exists(`${target}/review/SKILL.md`)).toBe(true);
        const syncedBefore = yield* manager.listSyncedState;
        expect(
          syncedBefore.installations
            .find((inst) => inst.skillId === reviewId)
            ?.cliExports.some((exp) => exp.targetId === "fixture" && exp.status === "exported"),
        ).toBe(true);

        // Diverge active working copy before narrowing scope -> backup is preserved and symlink removed.
        yield* fs.writeFileString(`${target}/review/script.sh`, "local-legacy-unsaved");
        yield* manager.updateSkillPolicyOrScope({
          skillId: reviewId,
          scope: {
            environments: { mode: "all" },
            tags: { mode: "selected", ids: [TagId.make("tag-dcim")] },
          },
        });
        expect(yield* fs.exists(`${target}/review`)).toBe(false);
        expect(
          (yield* manager.snapshot).skills.find((s) => s.id === reviewSkill.id)?.bindings,
        ).toEqual([]);
        const scopeBackups = yield* fs.readDirectory(
          `${stateDir}/skills/backups/cli-exports/${reviewId}`,
        );
        expect(scopeBackups.length).toBeGreaterThanOrEqual(1);

        // Refresh/reconcileAllSkills, configure adding targets, and restart must NEVER rebuild global bindings.
        yield* manager.mutate({ type: "refresh" });
        yield* manager.drain;
        expect(yield* fs.exists(`${target}/review`)).toBe(false);

        yield* manager.mutate({
          type: "configure",
          id: reviewSkill.id,
          policy: "manual",
          targetIds: ["fixture"],
        });
        yield* manager.drain;
        expect(yield* fs.exists(`${target}/review`)).toBe(false);
        expect((yield* manager.snapshot).lastFailureReason).toBe("conflict");

        const restarted = yield* restart;
        yield* restarted.drain;
        expect(yield* fs.exists(`${target}/review`)).toBe(false);
        expect(
          (yield* restarted.snapshot).skills.find((s) => s.id === reviewSkill.id)?.bindings,
        ).toEqual([]);

        // Remote deletion tombstone cleans legacy bindings, activePath, baselines, working, and skill_catalog,
        // backing up uncommitted edits first.
        yield* fs.writeFileString(
          `${target}/remote-del/SKILL.md`,
          "---\nname: remote-del\ndescription: Remote deleted skill\n---\nEdited before remote delete.\n",
        );
        const remoteDelDef = (yield* restarted.listSyncedState).definitions.find(
          (def) => def.id === remoteDelId,
        )!;
        const peerEnv = EnvironmentId.make("env-remote");
        yield* restarted.applyRemoteDefinitions({
          definitions: [
            {
              ...remoteDelDef,
              deleted: {
                value: IsoDateTime.make("2026-01-02T00:00:00.000Z"),
                clock: {
                  physicalMs: remoteDelDef.deleted.clock.physicalMs + 10_000,
                  logical: 0,
                  environmentId: peerEnv,
                },
              },
            },
          ],
        });
        expect(yield* fs.exists(`${target}/remote-del`)).toBe(false);
        expect(yield* fs.exists(`${stateDir}/skills/active/${remoteDelSkill.id}`)).toBe(false);
        expect(yield* fs.exists(`${stateDir}/skills/baselines/${remoteDelSkill.id}`)).toBe(false);
        expect(yield* fs.exists(`${stateDir}/skills/working/${remoteDelSkill.id}`)).toBe(false);
        expect((yield* restarted.snapshot).skills.some((s) => s.id === remoteDelSkill.id)).toBe(
          false,
        );
        const delBackups = yield* fs.readDirectory(
          `${stateDir}/skills/backups/deleted/${remoteDelId}`,
        );
        expect(delBackups).toHaveLength(1);
        expect(
          yield* fs.readFileString(
            `${stateDir}/skills/backups/deleted/${remoteDelId}/${delBackups[0]}/SKILL.md`,
          ),
        ).toContain("Edited before remote delete.");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "backs up and disables installation cliExports on target disable and cleans cliExports on unmanage (m1)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const { fs, directory, stateDir, source, target, manager } = yield* harness;
        const sourceSecond = `${directory}/source-second`;
        yield* fs.makeDirectory(sourceSecond, { recursive: true });
        yield* fs.writeFileString(
          `${sourceSecond}/SKILL.md`,
          "---\nname: second-skill\ndescription: Second skill\n---\nSecond.\n",
        );

        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
        });
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: sourceSecond,
          skill: "",
          targetIds: [],
        });
        yield* manager.drain;

        const snap = yield* manager.snapshot;
        const reviewLegacy = snap.skills.find((s) => s.name === "review")!;
        const secondLegacy = snap.skills.find((s) => s.name === "second-skill")!;
        const reviewId = SkillSyncStore.legacySkillIdToSkillId(reviewLegacy.id);
        const secondId = SkillSyncStore.legacySkillIdToSkillId(secondLegacy.id);

        // Export via setCliExport, edit external copy, then disable the target -> backs up and disables cliExport.
        yield* manager.setCliExport({ skillId: reviewId, targetId: "fixture", enabled: true });
        yield* fs.writeFileString(`${target}/review/script.sh`, "edited-before-target-disable");
        yield* manager.mutate({ type: "target.configure", targetId: "fixture", enabled: false });
        yield* manager.drain;

        expect(yield* fs.exists(`${target}/review`)).toBe(false);
        const afterDisableInst = (yield* manager.listSyncedState).installations.find(
          (inst) => inst.skillId === reviewId,
        )!;
        expect(afterDisableInst.cliExports[0]).toMatchObject({
          targetId: "fixture",
          exportedDigest: null,
          status: "disabled",
        });
        const targetDisableBackups = yield* fs.readDirectory(
          `${stateDir}/skills/backups/cli-exports/${reviewId}`,
        );
        expect(targetDisableBackups).toHaveLength(1);
        expect(
          yield* fs.readFileString(
            `${stateDir}/skills/backups/cli-exports/${reviewId}/${targetDisableBackups[0]}/script.sh`,
          ),
        ).toBe("edited-before-target-disable");

        // Re-enable target, export both skills via setCliExport, then unmanage with restore:false and restore:true.
        yield* manager.mutate({ type: "target.configure", targetId: "fixture", enabled: true });
        yield* manager.drain;
        yield* manager.setCliExport({ skillId: reviewId, targetId: "fixture", enabled: true });
        yield* manager.setCliExport({ skillId: secondId, targetId: "fixture", enabled: true });
        expect(yield* fs.exists(`${target}/review/SKILL.md`)).toBe(true);
        expect(yield* fs.exists(`${target}/second-skill/SKILL.md`)).toBe(true);

        yield* manager.mutate({ type: "unmanage", id: reviewLegacy.id, restore: false });
        yield* manager.mutate({ type: "unmanage", id: secondLegacy.id, restore: true });
        yield* manager.drain;

        expect(yield* fs.exists(`${target}/review`)).toBe(false);
        expect(yield* fs.exists(`${target}/second-skill`)).toBe(false);
        expect((yield* manager.listSyncedState).installations).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "rejects writing a foreign-origin local-only propagation policy on another host (m4)",
    () =>
      Effect.gen(function* () {
        const { source, manager } = yield* harness;
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator: source,
          skill: "",
          targetIds: [],
        });
        yield* manager.drain;
        const legacy = (yield* manager.snapshot).skills[0]!;
        const skillId = SkillSyncStore.legacySkillIdToSkillId(legacy.id);
        yield* manager.updateSkillPolicyOrScope({
          skillId,
          propagation: { mode: "trusted-all" },
        });

        const rejected = yield* manager
          .updateSkillPolicyOrScope({
            skillId,
            propagation: {
              mode: "local-only",
              originEnvironmentId: EnvironmentId.make("env-foreign-offline"),
            },
          })
          .pipe(Effect.result);
        expect(rejected._tag).toBe("Failure");
        if (rejected._tag === "Failure") {
          expect(rejected.failure.reason).toBe("conflict");
        }

        // Original shared propagation remains intact and was never overwritten.
        const synced = yield* manager.listSyncedState;
        expect(synced.definitions[0]?.propagation.value).toEqual({ mode: "trusted-all" });
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "installFromVerifiedDirectory commits verified digest directly, preserves version history on overwrite, and rejects foreign local-only or digest mismatch",
    () =>
      Effect.gen(function* () {
        const { fs, directory, target, stateDir, manager, packages } = yield* harness;
        const pkgDir = `${directory}/verified-pkg`;
        yield* fs.makeDirectory(`${pkgDir}/scripts`, { recursive: true });
        yield* fs.writeFileString(
          `${pkgDir}/SKILL.md`,
          "---\nname: market-helper\ndescription: First release\nversion: 1.0.0\n---\nVersion 1.\n",
        );
        yield* fs.writeFileString(`${pkgDir}/scripts/check.sh`, "#!/bin/sh\necho v1\n");
        const inspectedV1 = yield* packages.inspect(pkgDir);

        // 1. Foreign-origin local-only is rejected with conflict.
        const foreignRejected = yield* manager
          .installFromVerifiedDirectory({
            directory: pkgDir,
            expectedDigest: inspectedV1.digest,
            source: {
              kind: "skillhub",
              sourceId: "skillhub",
              locator: "market-helper",
              requestedSkill: "market-helper",
              registry: "https://api.skillhub.cn",
            },
            propagation: {
              mode: "local-only",
              originEnvironmentId: EnvironmentId.make("env-foreign"),
            },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(foreignRejected._tag).toBe("Failure");
        if (foreignRejected._tag === "Failure") {
          expect(foreignRejected.failure.reason).toBe("conflict");
        }

        // 2. Digest mismatch is rejected with candidate-changed.
        const mismatchRejected = yield* manager
          .installFromVerifiedDirectory({
            directory: pkgDir,
            expectedDigest: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            source: {
              kind: "skillhub",
              sourceId: "skillhub",
              locator: "market-helper",
              requestedSkill: "market-helper",
              registry: "https://api.skillhub.cn",
            },
            propagation: { mode: "trusted-all" },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(mismatchRejected._tag).toBe("Failure");
        if (mismatchRejected._tag === "Failure") {
          expect(mismatchRejected.failure.reason).toBe("candidate-changed");
        }

        // 3. First valid install writes versions/, .t3-release.json, synced tables, and legacy catalog with zero CLI exports.
        const deltaFiber = yield* Effect.forkChild(
          manager.syncChanges.pipe(Stream.take(1), Stream.runCollect),
        );
        yield* Effect.yieldNow;
        const first = yield* manager.installFromVerifiedDirectory({
          directory: pkgDir,
          expectedDigest: inspectedV1.digest,
          source: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "market-helper",
            requestedSkill: "market-helper",
            registry: "https://api.skillhub.cn",
          },
          versionLabel: "1.0.0",
          propagation: { mode: "trusted-all" },
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
        });
        const deltas = Array.from(yield* Fiber.join(deltaFiber));
        expect(deltas).toHaveLength(1);
        expect(deltas[0]?.changed.definitions[0]?.id).toBe(SkillId.make("market-helper"));
        expect(first.installation).toMatchObject({
          installedDigest: inspectedV1.digest,
          actualDigest: inspectedV1.digest,
          status: "installed",
          cliExports: [],
        });
        expect(yield* fs.exists(`${target}/market-helper`)).toBe(false);
        expect(
          yield* fs.exists(
            `${stateDir}/skills/versions/market-helper/${inspectedV1.digest}/.t3-release.json`,
          ),
        ).toBe(true);

        // 4. Overwriting same skill with v2 preserves v1 in both legacy versions and installation.localVersions.
        yield* fs.writeFileString(
          `${pkgDir}/SKILL.md`,
          "---\nname: market-helper\ndescription: Second release\nversion: 2.0.0\n---\nVersion 2.\n",
        );
        const inspectedV2 = yield* packages.inspect(pkgDir);
        const second = yield* manager.installFromVerifiedDirectory({
          directory: pkgDir,
          expectedDigest: inspectedV2.digest,
          source: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "market-helper",
            requestedSkill: "market-helper",
            registry: "https://api.skillhub.cn",
          },
          versionLabel: "2.0.0",
          propagation: { mode: "trusted-all" },
          scope: {
            environments: { mode: "selected", ids: [EnvironmentId.make("env-remote-only")] },
            tags: { mode: "all" },
          },
        });
        expect(second.definition.desiredRelease.value).toMatchObject({
          digest: inspectedV2.digest,
          baseDigest: inspectedV1.digest,
          versionLabel: "2.0.0",
          changeKind: "manual",
        });
        expect(second.installation).toMatchObject({
          installedDigest: null,
          actualDigest: null,
          status: "not-in-scope",
          cliExports: [],
        });
        expect(second.installation.localVersions).toEqual([inspectedV1.digest, inspectedV2.digest]);

        const snapshot = yield* manager.snapshot;
        const legacy = snapshot.skills.find((entry) => entry.id === "market-helper");
        expect(legacy?.activeDigest).toBeNull();
        expect(legacy?.bindings).toEqual([]);
        expect(legacy?.versions.map((entry) => entry.digest)).toEqual([
          inspectedV1.digest,
          inspectedV2.digest,
        ]);
        expect(snapshot.sources.some((entry) => entry.id === "skillhub")).toBe(true);

        // 5. Brand-new local-only install does not publish to syncChanges.
        const localOnlyDir = `${directory}/verified-local-only`;
        yield* fs.makeDirectory(localOnlyDir, { recursive: true });
        yield* fs.writeFileString(
          `${localOnlyDir}/SKILL.md`,
          "---\nname: private-skill\ndescription: Local only skill\n---\nPrivate.\n",
        );
        const inspectedPrivate = yield* packages.inspect(localOnlyDir);
        const privateDeltas: Array<SkillId> = [];
        const privateDeltaFiber = yield* Effect.forkChild(
          manager.syncChanges.pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                for (const def of event.changed.definitions) privateDeltas.push(def.id);
              }),
            ),
          ),
        );
        yield* Effect.yieldNow;
        yield* manager.installFromVerifiedDirectory({
          directory: localOnlyDir,
          expectedDigest: inspectedPrivate.digest,
          source: {
            kind: "git",
            sourceId: "private-git",
            locator: "https://git.example.test/private/repo.git",
            requestedSkill: "private-skill",
            registry: "https://git.example.test/private/repo.git",
          },
          propagation: { mode: "local-only", originEnvironmentId: EnvironmentId.make("local") },
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
        });
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(privateDeltaFiber);
        expect(privateDeltas).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "supports full check, update, rollback, inspect(diff), exportSkill, and remove lifecycle after installFromVerifiedDirectory without ENOENT",
    () =>
      Effect.gen(function* () {
        const { fs, source, stateDir, manager, packages } = yield* harness;
        const inspectedV1 = yield* packages.inspect(source);

        yield* manager.installFromVerifiedDirectory({
          directory: source,
          expectedDigest: inspectedV1.digest,
          source: {
            kind: "local",
            sourceId: "local",
            locator: source,
            requestedSkill: "",
          },
          versionLabel: "1.0.0",
          propagation: { mode: "local-only", originEnvironmentId: EnvironmentId.make("local") },
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          policy: "notify",
        });

        // Marketplace install maintains immutable versions/<id>/<digest> without legacy active/<id>.
        expect(yield* fs.exists(`${stateDir}/skills/active/review`)).toBe(false);

        // Upstream publishes v2.
        yield* fs.writeFileString(`${source}/script.sh`, "second");
        const inspectedV2 = yield* packages.inspect(source);

        // 1. check detects v2 without ENOENT even though active/<id> does not exist.
        yield* manager.mutate({ type: "check", id: "review" });
        yield* manager.drain;
        const afterCheck = yield* manager.snapshot;
        expect(afterCheck.jobs?.at(-1)?.status).toBe("completed");
        expect(afterCheck.skills.find((entry) => entry.id === "review")).toMatchObject({
          activeDigest: inspectedV1.digest,
          availableDigest: inspectedV2.digest,
          status: "ready",
        });
        expect(yield* fs.exists(`${stateDir}/skills/active/review`)).toBe(false);

        // 2. inspect(diff) and exportSkill both resolve versions/<id>/<digest> when active/<id> is absent.
        const preUpdateDiff = yield* manager.inspect({ type: "diff", id: "review" });
        expect(preUpdateDiff.digest).toBe(inspectedV1.digest);
        expect(preUpdateDiff.candidateDigest).toBe(inspectedV2.digest);
        expect(preUpdateDiff.files.find((file) => file.path === "script.sh")).toMatchObject({
          status: "changed",
          before: "first",
          after: "second",
        });
        const preUpdateExport = yield* manager.exportSkill({ id: "review" });
        expect(preUpdateExport.name).toBe("review");
        expect(preUpdateExport.files.find((file) => file.path === "script.sh")?.contents).toBe(
          Buffer.from("first").toString("base64"),
        );

        // 3. update activates v2 cleanly.
        yield* manager.mutate({ type: "update", id: "review" });
        yield* manager.drain;
        const afterUpdate = yield* manager.snapshot;
        expect(afterUpdate.jobs?.at(-1)?.status).toBe("completed");
        expect(afterUpdate.skills.find((entry) => entry.id === "review")).toMatchObject({
          activeDigest: inspectedV2.digest,
          availableDigest: null,
          status: "ready",
        });

        // 4. rollback reverts to v1 cleanly.
        yield* manager.mutate({ type: "rollback", id: "review", digest: inspectedV1.digest });
        yield* manager.drain;
        const afterRollback = yield* manager.snapshot;
        expect(afterRollback.jobs?.at(-1)?.status).toBe("completed");
        expect(afterRollback.skills.find((entry) => entry.id === "review")).toMatchObject({
          activeDigest: inspectedV1.digest,
          policy: "pinned",
          status: "ready",
        });

        // 5. inspect(diff) and exportSkill continue working after rollback.
        const postRollbackDiff = yield* manager.inspect({ type: "diff", id: "review" });
        expect(postRollbackDiff.digest).toBe(inspectedV1.digest);
        const postRollbackExport = yield* manager.exportSkill({ id: "review" });
        expect(postRollbackExport.name).toBe("review");

        // 6. remove succeeds cleanly.
        yield* manager.mutate({ type: "remove", id: "review" });
        yield* manager.drain;
        const afterRemove = yield* manager.snapshot;
        expect(afterRemove.jobs?.at(-1)?.status).toBe("completed");
        expect(afterRemove.skills).toEqual([]);

        // 7. Direct remove immediately after installFromVerifiedDirectory (no active/<id>) also succeeds.
        yield* manager.installFromVerifiedDirectory({
          directory: source,
          expectedDigest: inspectedV2.digest,
          source: {
            kind: "local",
            sourceId: "local",
            locator: source,
            requestedSkill: "",
          },
          propagation: { mode: "local-only", originEnvironmentId: EnvironmentId.make("local") },
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
        });
        expect(yield* fs.exists(`${stateDir}/skills/active/review`)).toBe(false);
        yield* manager.mutate({ type: "remove", id: "review" });
        yield* manager.drain;
        expect((yield* manager.snapshot).jobs?.at(-1)?.status).toBe("completed");
        expect((yield* manager.snapshot).skills).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "revokes and backs up modified cliExports and legacy bindings when installFromVerifiedDirectory overwrites an existing skill",
    () =>
      Effect.gen(function* () {
        const { fs, directory, source, target, targets, refreshed, stateDir, manager, packages } =
          yield* harness;
        const exportDir = `${directory}/export-cli/skills`;
        yield* fs.makeDirectory(exportDir, { recursive: true });
        yield* Ref.set(targets, [
          { id: "fixture", label: "Fixture", directory: target },
          { id: "export-cli", label: "Export CLI", directory: exportDir },
        ]);

        // Install v1 via installFromVerifiedDirectory, then attach legacy binding (backing up pre-existing dir).
        const inspectedV1 = yield* packages.inspect(source);
        yield* manager.installFromVerifiedDirectory({
          directory: source,
          expectedDigest: inspectedV1.digest,
          source: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "review",
            requestedSkill: "review",
            registry: "https://api.skillhub.cn",
          },
          propagation: { mode: "trusted-all" },
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
        });
        yield* fs.makeDirectory(`${target}/review`, { recursive: true });
        yield* fs.writeFileString(
          `${target}/review/SKILL.md`,
          "---\nname: review\ndescription: Pre-existing unmanaged\n---\nOld copy.\n",
        );
        yield* manager.mutate({
          type: "configure",
          id: "review",
          policy: "automatic",
          targetIds: ["fixture"],
        });
        yield* manager.drain;
        expect(yield* fs.exists(`${stateDir}/skills/active/review`)).toBe(true);
        const beforeOverwrite = (yield* manager.snapshot).skills.find(
          (entry) => entry.id === "review",
        )!;
        expect(beforeOverwrite.bindings.length).toBeGreaterThan(0);
        expect(beforeOverwrite.backups?.length ?? 0).toBeGreaterThan(0);

        // Create a real-copy CLI export and introduce an unsaved local edit.
        yield* manager.setCliExport({
          skillId: SkillId.make("review"),
          targetId: "export-cli",
          enabled: true,
        });
        yield* fs.writeFileString(`${exportDir}/review/script.sh`, "unsaved-export-edit-1");

        // Prepare v2 package and overwrite via installFromVerifiedDirectory with tag-scoped mode.
        const pkgDir = `${directory}/overwrite-pkg`;
        yield* fs.makeDirectory(pkgDir, { recursive: true });
        yield* fs.writeFileString(
          `${pkgDir}/SKILL.md`,
          "---\nname: review\ndescription: Marketplace v2\n---\nVersion 2.\n",
        );
        yield* fs.writeFileString(`${pkgDir}/script.sh`, "v2");
        const inspectedV2 = yield* packages.inspect(pkgDir);

        yield* Ref.set(refreshed, []);
        const tagScopedResult = yield* manager.installFromVerifiedDirectory({
          directory: pkgDir,
          expectedDigest: inspectedV2.digest,
          source: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "review",
            requestedSkill: "review",
            registry: "https://api.skillhub.cn",
          },
          propagation: { mode: "trusted-all" },
          scope: {
            environments: { mode: "all" },
            tags: { mode: "selected", ids: [TagId.make("backend")] },
          },
        });

        expect(tagScopedResult.installation).toMatchObject({
          installedDigest: inspectedV2.digest,
          actualDigest: inspectedV2.digest,
          status: "installed",
          cliExports: [],
        });
        expect(yield* fs.exists(`${exportDir}/review`)).toBe(false);
        expect(yield* fs.exists(`${target}/review`)).toBe(false);
        expect(yield* fs.exists(`${stateDir}/skills/active/review`)).toBe(false);
        expect((yield* Ref.get(refreshed)).length).toBeGreaterThan(0);

        // Modified CLI export was backed up under backups/cli-exports/review/.
        const backupEntries1 = yield* fs.readDirectory(
          `${stateDir}/skills/backups/cli-exports/review`,
        );
        expect(backupEntries1.length).toBeGreaterThanOrEqual(1);
        const backedUpContents1 = yield* Effect.forEach(backupEntries1, (entry) =>
          fs
            .readFileString(`${stateDir}/skills/backups/cli-exports/review/${entry}/script.sh`)
            .pipe(Effect.orElseSucceed(() => "")),
        );
        expect(backedUpContents1).toContain("unsaved-export-edit-1");

        // Legacy catalog preserves backups while resetting bindings.
        const afterTagScoped = (yield* manager.snapshot).skills.find(
          (entry) => entry.id === "review",
        )!;
        expect(afterTagScoped.bindings).toEqual([]);
        expect(afterTagScoped.activeDigest).toBe(inspectedV2.digest);
        expect(afterTagScoped.backups).toEqual(beforeOverwrite.backups);

        // Now switch back to global tag scope, create another modified CLI export, and reinstall as not-in-scope.
        yield* manager.updateSkillPolicyOrScope({
          skillId: SkillId.make("review"),
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
        });
        yield* manager.setCliExport({
          skillId: SkillId.make("review"),
          targetId: "export-cli",
          enabled: true,
        });
        yield* fs.writeFileString(`${exportDir}/review/script.sh`, "unsaved-export-edit-2");

        yield* fs.writeFileString(`${pkgDir}/script.sh`, "v3");
        const inspectedV3 = yield* packages.inspect(pkgDir);
        const notInScopeResult = yield* manager.installFromVerifiedDirectory({
          directory: pkgDir,
          expectedDigest: inspectedV3.digest,
          source: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "review",
            requestedSkill: "review",
            registry: "https://api.skillhub.cn",
          },
          propagation: { mode: "trusted-all" },
          scope: {
            environments: { mode: "selected", ids: [EnvironmentId.make("env-remote-only")] },
            tags: { mode: "all" },
          },
        });

        expect(notInScopeResult.installation).toMatchObject({
          installedDigest: null,
          actualDigest: null,
          status: "not-in-scope",
          cliExports: [],
        });
        expect(yield* fs.exists(`${exportDir}/review`)).toBe(false);
        expect(yield* fs.exists(`${stateDir}/skills/active/review`)).toBe(false);
        const backupEntries2 = yield* fs.readDirectory(
          `${stateDir}/skills/backups/cli-exports/review`,
        );
        const backedUpContents2 = yield* Effect.forEach(backupEntries2, (entry) =>
          fs
            .readFileString(`${stateDir}/skills/backups/cli-exports/review/${entry}/script.sh`)
            .pipe(Effect.orElseSucceed(() => "")),
        );
        expect(backedUpContents2).toContain("unsaved-export-edit-2");

        const afterNotInScope = (yield* manager.snapshot).skills.find(
          (entry) => entry.id === "review",
        )!;
        expect(afterNotInScope.activeDigest).toBeNull();
        expect(afterNotInScope.bindings).toEqual([]);
        expect(afterNotInScope.backups).toEqual(beforeOverwrite.backups);
        expect(afterNotInScope.versions.some((entry) => entry.digest === inspectedV3.digest)).toBe(
          true,
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "installFromVerifiedDirectory always includes previousPropagations when narrowing selected-environments",
    () =>
      Effect.gen(function* () {
        const { fs, directory, manager, packages } = yield* harness;
        const pkgDir = `${directory}/narrow-prop-pkg`;
        yield* fs.makeDirectory(pkgDir, { recursive: true });
        yield* fs.writeFileString(
          `${pkgDir}/SKILL.md`,
          "---\nname: narrow-prop\ndescription: Propagation narrowing test\n---\nBody.\n",
        );
        const inspected = yield* packages.inspect(pkgDir);

        const initialPropagation = {
          mode: "selected-environments" as const,
          environmentIds: [
            EnvironmentId.make("local"),
            EnvironmentId.make("env-a"),
            EnvironmentId.make("env-b"),
          ],
        };
        yield* manager.installFromVerifiedDirectory({
          directory: pkgDir,
          expectedDigest: inspected.digest,
          source: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "narrow-prop",
            requestedSkill: "narrow-prop",
            registry: "https://api.skillhub.cn",
          },
          propagation: initialPropagation,
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
        });

        const deltaFiber = yield* Effect.forkChild(
          manager.syncChanges.pipe(Stream.take(1), Stream.runCollect),
        );
        yield* Effect.yieldNow;

        yield* manager.installFromVerifiedDirectory({
          directory: pkgDir,
          expectedDigest: inspected.digest,
          source: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "narrow-prop",
            requestedSkill: "narrow-prop",
            registry: "https://api.skillhub.cn",
          },
          propagation: {
            mode: "selected-environments",
            environmentIds: [EnvironmentId.make("local"), EnvironmentId.make("env-a")],
          },
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
        });

        const deltas = Array.from(yield* Fiber.join(deltaFiber));
        expect(deltas).toHaveLength(1);
        expect(deltas[0]?.previousPropagations?.get(SkillId.make("narrow-prop"))).toEqual(
          initialPropagation,
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "fetches marketplace entries hosted inside a custom git source during check, update, and tryMaterializeFromSource",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-skills-git-marketplace-",
        });
        const upstreamDir = `${directory}/upstream-plugin`;
        const targetDir = `${directory}/agent/skills`;
        yield* fs.makeDirectory(upstreamDir, { recursive: true });
        yield* fs.makeDirectory(targetDir, { recursive: true });
        yield* fs.writeFileString(
          `${upstreamDir}/SKILL.md`,
          "---\nname: ext-plugin\ndescription: External marketplace entry in git source\n---\nv1\n",
        );

        const baseLayer = Layer.mergeAll(
          Settings.ServerSettingsService.layerTest({ meituanIntegrationEnabled: false }),
          SkillProjectionRegistry.layer,
          SkillSyncStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
          Layer.succeed(SkillHost.SkillHost, {
            targets: Effect.succeed([{ id: "fixture", label: "Fixture", directory: targetDir }]),
            discovered: Effect.succeed([]),
            busy: Effect.succeed(false),
            refresh: () => Effect.void,
          }),
        ).pipe(Layer.provideMerge(ServerConfig.layerTest(directory, directory)));
        const realPackagesCtx = yield* Layer.build(
          SkillPackages.layer.pipe(Layer.provideMerge(baseLayer)),
        );
        const realPackages = Context.get(realPackagesCtx, SkillPackages.SkillPackages);
        const fetchedKinds: Array<string> = [];
        const customPackages: SkillPackages.SkillPackages["Service"] = {
          ...realPackages,
          fetch: (input) =>
            Effect.gen(function* () {
              fetchedKinds.push(input.source.kind);
              if (input.source.kind !== "marketplace") {
                return yield* new SkillManagerError({
                  operation: "fetch",
                  reason: "not-found",
                  diagnostics: `Expected marketplace source kind, received ${input.source.kind}`,
                });
              }
              return yield* realPackages.inspect(upstreamDir, `${input.staging}/package`);
            }),
        };
        const managerCtx = yield* Layer.build(
          SkillManager.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeedContext(realPackagesCtx),
                Layer.succeed(SkillPackages.SkillPackages, customPackages),
              ),
            ),
          ),
        );
        const manager = Context.get(managerCtx, SkillManager.SkillManager);
        const syncStore = Context.get(realPackagesCtx, SkillSyncStore.SkillSyncStore);
        const stateDir = Context.get(realPackagesCtx, ServerConfig.ServerConfig).stateDir;

        const repoUrl = "https://git.example.test/team/marketplace-repo.git";
        yield* manager.mutate({
          type: "source.save",
          source: {
            id: "team-git",
            label: "Team Git",
            kind: "git",
            enabled: true,
            executable: "",
            registry: repoUrl,
          },
        });
        yield* manager.drain;

        const v1 = yield* realPackages.inspect(upstreamDir);
        yield* manager.installFromVerifiedDirectory({
          directory: upstreamDir,
          expectedDigest: v1.digest,
          source: {
            kind: "marketplace",
            sourceId: "team-git",
            locator: repoUrl,
            requestedSkill: "ext-plugin",
            registry: repoUrl,
          },
          propagation: { mode: "trusted-all" },
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          policy: "notify",
        });

        // Upstream updates to v2 -> check & update must fetch using effective kind "marketplace".
        yield* fs.writeFileString(
          `${upstreamDir}/SKILL.md`,
          "---\nname: ext-plugin\ndescription: External marketplace entry in git source\n---\nv2\n",
        );
        const v2 = yield* realPackages.inspect(upstreamDir);
        yield* manager.mutate({ type: "check", id: "ext-plugin" });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills.find((s) => s.id === "ext-plugin")).toMatchObject({
          activeDigest: v1.digest,
          availableDigest: v2.digest,
        });

        yield* manager.mutate({ type: "update", id: "ext-plugin" });
        yield* manager.drain;
        expect((yield* manager.snapshot).skills.find((s) => s.id === "ext-plugin")).toMatchObject({
          activeDigest: v2.digest,
          availableDigest: null,
        });
        expect(
          (yield* syncStore.getDefinition(SkillId.make("ext-plugin")))?.meta.value.source.kind,
        ).toBe("marketplace");

        // Upstream updates to v3 -> tryMaterializeFromSource also uses effective kind "marketplace".
        yield* fs.writeFileString(
          `${upstreamDir}/SKILL.md`,
          "---\nname: ext-plugin\ndescription: External marketplace entry in git source\n---\nv3\n",
        );
        const v3 = yield* realPackages.inspect(upstreamDir);
        const materialized = yield* manager.tryMaterializeFromSource({
          skillId: SkillId.make("ext-plugin"),
          digest: v3.digest,
        });
        expect(materialized).toEqual({
          materialized: true,
          directory: `${stateDir}/skills/versions/ext-plugin/${v3.digest}`,
        });
        expect(fetchedKinds).toEqual(["marketplace", "marketplace"]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "unmanages freshly marketplace-installed skills without legacy active/<id> directory",
    () =>
      Effect.gen(function* () {
        const { fs, directory, stateDir, manager } = yield* harness;
        const realPackages = yield* SkillPackages.SkillPackages.pipe(
          Effect.provide(
            SkillPackages.layer.pipe(
              Layer.provide(
                ServerConfig.layerTest(directory, directory).pipe(
                  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        );
        const upstreamDir = `${directory}/fresh-marketplace-skill`;
        yield* fs.makeDirectory(upstreamDir, { recursive: true });
        yield* fs.writeFileString(
          `${upstreamDir}/SKILL.md`,
          "---\nname: fresh-mkt\ndescription: Fresh marketplace skill\n---\nHello.\n",
        );
        const inspected = yield* realPackages.inspect(upstreamDir);

        yield* manager.installFromVerifiedDirectory({
          directory: upstreamDir,
          expectedDigest: inspected.digest,
          source: {
            kind: "skillhub",
            sourceId: "tencent-skillhub",
            locator: "fresh-mkt",
            requestedSkill: "fresh-mkt",
            registry: "https://api.skillhub.cn",
          },
          propagation: { mode: "trusted-all" },
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          policy: "notify",
        });

        expect(yield* fs.exists(`${stateDir}/skills/active/fresh-mkt`)).toBe(false);

        yield* manager.mutate({ type: "unmanage", id: "fresh-mkt", restore: false });
        yield* manager.drain;

        expect((yield* manager.snapshot).skills.some((s) => s.id === "fresh-mkt")).toBe(false);
        expect(
          (yield* manager.listSyncedState).installations.find(
            (inst) => inst.skillId === "fresh-mkt",
          )?.status,
        ).toBe("metadata-only");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "source.save rejects non-loopback HTTP marketplace.json manifests and git refs with surrounding whitespace",
    () =>
      Effect.gen(function* () {
        const { manager } = yield* harness;

        // 1. Plaintext non-loopback HTTP marketplace.json must be rejected (case-insensitive).
        for (const badRegistry of [
          "http://example.com/marketplace.json",
          "HTTP://example.com/CATALOG.JSON",
        ]) {
          yield* manager.mutate({
            type: "source.save",
            source: {
              id: "bad-http-manifest",
              label: "Bad HTTP Manifest",
              kind: "marketplace",
              enabled: true,
              executable: "",
              registry: badRegistry,
            },
          });
          yield* manager.drain;
          const snap = yield* manager.snapshot;
          expect(snap.jobs?.at(-1)).toMatchObject({
            status: "failed",
            reason: "invalid-package",
          });
          expect(snap.sources.some((s) => s.id === "bad-http-manifest")).toBe(false);
        }

        // 2. Trailing or leading whitespace in #ref must be rejected without silent trimming.
        for (const badRefRegistry of [
          "https://git.example.com/org/skills.git#main ",
          "https://git.example.com/org/skills.git# main",
        ]) {
          yield* manager.mutate({
            type: "source.save",
            source: {
              id: "bad-ref-git",
              label: "Bad Ref Git",
              kind: "git",
              enabled: true,
              executable: "",
              registry: badRefRegistry,
            },
          });
          yield* manager.drain;
          const snap = yield* manager.snapshot;
          expect(snap.jobs?.at(-1)).toMatchObject({
            status: "failed",
            reason: "invalid-package",
          });
          expect(snap.sources.some((s) => s.id === "bad-ref-git")).toBe(false);
        }

        // 3. Loopback HTTP marketplace.json, HTTPS marketplace.json, and clean Git #ref are accepted.
        yield* manager.mutate({
          type: "source.save",
          source: {
            id: "loopback-manifest",
            label: "Loopback Manifest",
            kind: "marketplace",
            enabled: true,
            executable: "",
            registry: "http://127.0.0.1:8080/marketplace.json",
          },
        });
        yield* manager.mutate({
          type: "source.save",
          source: {
            id: "https-manifest",
            label: "HTTPS Manifest",
            kind: "marketplace",
            enabled: true,
            executable: "",
            registry: "https://example.com/marketplace.json",
          },
        });
        yield* manager.mutate({
          type: "source.save",
          source: {
            id: "clean-ref-git",
            label: "Clean Ref Git",
            kind: "git",
            enabled: true,
            executable: "",
            registry: "https://git.example.com/org/skills.git#main",
          },
        });
        yield* manager.drain;

        const finalSnapshot = yield* manager.snapshot;
        expect(finalSnapshot.sources.some((s) => s.id === "loopback-manifest")).toBe(true);
        expect(finalSnapshot.sources.some((s) => s.id === "https-manifest")).toBe(true);
        expect(finalSnapshot.sources.some((s) => s.id === "clean-ref-git")).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "batches scheduled daily checks atomically and coalesces staggered siblings from the same repository",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-batch-tick-" });
        const targetDir = `${directory}/agent/skills`;
        const alphaDir = `${directory}/upstream/repo-a/alpha`;
        const betaDir = `${directory}/upstream/repo-a/beta`;
        const gammaDir = `${directory}/upstream/repo-a/gamma`;
        const soloDir = `${directory}/upstream/repo-b/solo`;
        for (const [dir, name] of [
          [alphaDir, "alpha"],
          [betaDir, "beta"],
          [gammaDir, "gamma"],
          [soloDir, "solo"],
        ] as const) {
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFileString(
            `${dir}/SKILL.md`,
            `---\nname: ${name}\ndescription: ${name} skill\n---\nv1\n`,
          );
        }

        const baseLayer = Layer.mergeAll(
          Settings.ServerSettingsService.layerTest({ meituanIntegrationEnabled: false }),
          SkillProjectionRegistry.layer,
          SkillSyncStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
          Layer.succeed(SkillHost.SkillHost, {
            targets: Effect.succeed([{ id: "fixture", label: "Fixture", directory: targetDir }]),
            discovered: Effect.succeed([]),
            busy: Effect.succeed(false),
            refresh: () => Effect.void,
          }),
        ).pipe(Layer.provideMerge(ServerConfig.layerTest(directory, directory)));
        const realPackagesCtx = yield* Layer.build(
          SkillPackages.layer.pipe(Layer.provideMerge(baseLayer)),
        );
        const realPackages = Context.get(realPackagesCtx, SkillPackages.SkillPackages);
        const fetchCalls: Array<string> = [];
        const fetchAllCalls: Array<string> = [];
        const repoDirs: Record<string, Record<string, string>> = {
          "org/repo-a": { alpha: alphaDir, beta: betaDir, gamma: gammaDir },
          "org/repo-b": { solo: soloDir },
        };
        const customPackages: SkillPackages.SkillPackages["Service"] = {
          ...realPackages,
          fetch: (input) =>
            Effect.gen(function* () {
              fetchCalls.push(`${input.locator}:${input.skill}`);
              const dir = repoDirs[input.locator]?.[input.skill];
              if (!dir) {
                return yield* new SkillManagerError({ operation: "fetch", reason: "not-found" });
              }
              return yield* realPackages.inspect(dir, `${input.staging}/package`);
            }),
          fetchAll: (input) =>
            Effect.gen(function* () {
              fetchAllCalls.push(input.locator);
              const entries = Object.entries(repoDirs[input.locator] ?? {});
              const rootDir = `${input.staging}/all`;
              yield* fs.makeDirectory(rootDir, { recursive: true }).pipe(Effect.orDie);
              const candidates: Array<{
                readonly name: string;
                readonly description: string;
                readonly directory: string;
              }> = [];
              for (const [name, sourceDir] of entries) {
                const dest = `${rootDir}/${name}`;
                const inspected = yield* realPackages.inspect(sourceDir, dest);
                candidates.push({
                  name: inspected.name,
                  description: inspected.description,
                  directory: dest,
                });
              }
              return { root: rootDir, candidates };
            }),
        };
        const managerCtx = yield* Layer.build(
          SkillManager.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeedContext(realPackagesCtx),
                Layer.succeed(SkillPackages.SkillPackages, customPackages),
              ),
            ),
          ),
        );
        const manager = Context.get(managerCtx, SkillManager.SkillManager);

        // Install interleaved across repo-a and repo-b, with staggered checkedAt timestamps:
        // alpha at t=0, solo at t=0, beta at t+5m (within 15m coalesce lead), gamma at t+60m (outside lead).
        yield* manager.mutate({
          type: "install",
          sourceId: "community",
          locator: "org/repo-a",
          skill: "alpha",
          targetIds: ["fixture"],
        });
        yield* manager.mutate({
          type: "install",
          sourceId: "community",
          locator: "org/repo-b",
          skill: "solo",
          targetIds: ["fixture"],
        });
        yield* manager.drain;

        yield* TestClock.adjust("5 minutes");
        yield* manager.mutate({
          type: "install",
          sourceId: "community",
          locator: "org/repo-a",
          skill: "beta",
          targetIds: ["fixture"],
        });
        yield* manager.drain;

        yield* TestClock.adjust("55 minutes");
        yield* manager.mutate({
          type: "install",
          sourceId: "community",
          locator: "org/repo-a",
          skill: "gamma",
          targetIds: ["fixture"],
        });
        yield* manager.drain;

        fetchCalls.length = 0;
        fetchAllCalls.length = 0;

        // Advance to 24h after alpha/solo: beta is 5m shy of 24h (coalesced), gamma is 60m shy (not coalesced).
        yield* TestClock.adjust("23 hours");
        yield* manager.tick;
        yield* manager.drain;

        expect(fetchAllCalls).toEqual(["org/repo-a"]);
        expect(fetchCalls).toEqual(["org/repo-b:solo"]);

        const snap = yield* manager.snapshot;
        const alpha = snap.skills.find((s) => s.name === "alpha")!;
        const beta = snap.skills.find((s) => s.name === "beta")!;
        const gamma = snap.skills.find((s) => s.name === "gamma")!;
        expect(alpha.checkedAt).not.toBeNull();
        expect(beta.checkedAt).toBe(alpha.checkedAt);
        expect(gamma.checkedAt).not.toBe(alpha.checkedAt);

        // An activate-only update job with a pinned digest does not trigger fetchAll for a sibling.
        fetchCalls.length = 0;
        fetchAllCalls.length = 0;
        yield* fs.writeFileString(
          `${betaDir}/SKILL.md`,
          "---\nname: beta\ndescription: beta skill\n---\nv2\n",
        );
        yield* manager.mutate({ type: "policy", id: beta.id, policy: "notify" });
        yield* manager.drain;
        yield* manager.mutate({ type: "check", id: beta.id });
        yield* manager.drain;
        const betaWithAvailable = (yield* manager.snapshot).skills.find((s) => s.id === beta.id)!;
        expect(betaWithAvailable.availableDigest).not.toBeNull();

        fetchCalls.length = 0;
        fetchAllCalls.length = 0;
        yield* manager.mutate({
          type: "batch",
          operations: [
            { type: "check", id: alpha.id },
            { type: "update", id: beta.id, digest: betaWithAvailable.availableDigest! },
          ],
        });
        yield* manager.drain;
        expect(fetchAllCalls).toEqual([]);
        expect(fetchCalls).toEqual(["org/repo-a:alpha"]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
