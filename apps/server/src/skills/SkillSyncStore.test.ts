import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  IsoDateTime,
  SKILL_CLOCK_MAX_SKEW_MS,
  SkillCatalog,
  SkillId,
  type SkillClock,
  type SkillDefinition,
  type SkillInstallation,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Sqlite from "../persistence/Sqlite.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as SkillSyncStore from "./SkillSyncStore.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const encodeCatalog = Schema.encodeEffect(Schema.fromJsonString(SkillCatalog));

const makeLayer = Layer.merge(
  SkillSyncStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
  NodeServices.layer,
);

const sampleDefinition = (
  id: string,
  clock: SkillClock,
  digest = "digest-v1",
): SkillDefinition => ({
  id: SkillId.make(id),
  createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
  createdByEnvironmentId: envA,
  meta: {
    value: {
      name: id,
      description: `Description for ${id}`,
      source: {
        kind: "skills",
        sourceId: "community",
        locator: "org/repo",
        requestedSkill: id,
      },
      policy: "automatic",
    },
    clock,
  },
  desiredRelease: {
    value: {
      digest,
      changeKind: "manual",
      updatedByEnvironmentId: envA,
    },
    clock,
  },
  propagation: {
    value: { mode: "trusted-all" },
    clock,
  },
  scope: {
    value: {
      environments: { mode: "selected", ids: [envA] },
      tags: { mode: "all" },
    },
    clock,
  },
  deleted: {
    value: null,
    clock,
  },
});

const sampleInstallation = (
  id: string,
  digest: string | null = "digest-v1",
): SkillInstallation => ({
  skillId: SkillId.make(id),
  environmentId: envA,
  installedDigest: digest,
  actualDigest: digest,
  availableUpstreamDigest: null,
  status: digest ? "installed" : "waiting-transfer",
  failureReason: null,
  failureDetail: null,
  localVersions: digest ? [digest] : [],
  cliExports: [],
  lastSyncedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
});

describe("SkillSyncStore", () => {
  it.effect("creates sync tables via migration 208 while preserving legacy skill tables", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name IN (
            'skill_catalog',
            'skill_jobs',
            'skill_definitions',
            'skill_installations',
            'skill_hlc_state',
            'skill_revoked_cleanup'
          )
        ORDER BY name ASC
      `;
      expect(tables.map((row) => row.name)).toEqual([
        "skill_catalog",
        "skill_definitions",
        "skill_hlc_state",
        "skill_installations",
        "skill_jobs",
        "skill_revoked_cleanup",
      ]);
      // Running migrations again must remain idempotent.
      expect(yield* runMigrations()).toEqual([]);
    }).pipe(Effect.provide(makeLayer)),
  );

  it.effect("performs transactional CRUD for definitions and installations", () =>
    Effect.gen(function* () {
      const store = yield* SkillSyncStore.SkillSyncStore;
      const clock = yield* store.advanceClock(envA);
      const def = sampleDefinition("review", clock);
      const inst = sampleInstallation("review");

      yield* store.upsertDefinitions([def]);
      yield* store.saveInstallation(inst);

      expect(yield* store.getDefinition(def.id)).toEqual(def);
      expect(yield* store.listDefinitions).toEqual([def]);
      expect(yield* store.getInstallation(def.id)).toEqual(inst);
      expect(yield* store.listInstallations).toEqual([inst]);

      yield* store.deleteInstallation(def.id);
      expect(yield* store.getInstallation(def.id)).toBeNull();
      expect(yield* store.listInstallations).toEqual([]);
    }).pipe(Effect.provide(makeLayer)),
  );

  it.effect("persists HLC high-water mark so clocks never regress across restarts", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_700_000_000_000);
      const sql = yield* SqlClient.SqlClient;
      const store1 = yield* SkillSyncStore.SkillSyncStore;
      const first = yield* store1.advanceClock(envA);
      const second = yield* store1.advanceClock(envA);
      expect(first).toEqual({ physicalMs: 1_700_000_000_000, logical: 0, environmentId: envA });
      expect(second).toEqual({ physicalMs: 1_700_000_000_000, logical: 1, environmentId: envA });

      // Simulate restart with a backward wall-clock jump; HLC must continue advancing monotonically.
      yield* TestClock.setTime(1_699_999_000_000);
      const restarted = yield* SkillSyncStore.SkillSyncStore.pipe(
        Effect.provide(SkillSyncStore.layer),
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      const third = yield* restarted.advanceClock(envA);
      expect(third).toEqual({ physicalMs: 1_700_000_000_000, logical: 2, environmentId: envA });
    }).pipe(Effect.provide(makeLayer)),
  );

  it.effect("logs clock-skew-warning and refuses to pollute HLC when remote exceeds 24h skew", () =>
    Effect.gen(function* () {
      const baseNow = 1_700_000_000_000;
      yield* TestClock.setTime(baseNow);
      const warnings: Array<string> = [];
      const logger = Logger.make((options) => {
        if (options.logLevel === "Warn") warnings.push(String(options.message));
      });
      const store = yield* SkillSyncStore.SkillSyncStore;
      const initial = yield* store.advanceClock(envA);
      expect(initial.physicalMs).toBe(baseNow);

      const normalRemote = yield* store.observeClock(
        { physicalMs: baseNow + 5_000, logical: 3, environmentId: envB },
        envA,
      );
      expect(normalRemote.clockSkewWarning).toBe(false);
      expect(normalRemote.next.physicalMs).toBe(baseNow + 5_000);
      expect(normalRemote.next.logical).toBe(3);

      const skewedRemote = yield* store
        .observeClock(
          {
            physicalMs: baseNow + SKILL_CLOCK_MAX_SKEW_MS + 3_600_000,
            logical: 0,
            environmentId: envB,
          },
          envA,
        )
        .pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
      expect(skewedRemote.clockSkewWarning).toBe(true);
      expect(skewedRemote.next.physicalMs).toBe(baseNow + 5_000);
      expect(warnings.length).toBeGreaterThan(0);

      // Next local advance must not be poisoned by the 25h-fast remote timestamp.
      const afterSkew = yield* store.advanceClock(envA);
      expect(afterSkew.physicalMs).toBe(baseNow + 5_000);
      expect(afterSkew.logical).toBe(4);
    }).pipe(Effect.provide(makeLayer)),
  );

  it.effect(
    "idempotently migrates legacy skill_catalog entries with safe propagation defaults and cliExports",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_010_000);
        const sql = yield* SqlClient.SqlClient;
        const store = yield* SkillSyncStore.SkillSyncStore;
        const legacyCatalog: SkillCatalog = {
          lastFailure: null,
          customTargets: [],
          sources: [
            {
              id: "local",
              label: "Local import",
              kind: "local",
              enabled: true,
              executable: "",
              registry: "",
            },
            {
              id: "community",
              label: "Git / HTTP",
              kind: "skills",
              enabled: true,
              executable: "",
              registry: "https://registry.npmjs.org",
            },
            {
              id: "meituan",
              label: "Meituan Skills",
              kind: "mtskills",
              enabled: true,
              executable: "mtskills",
              registry: "http://r.npm.sankuai.com",
            },
          ],
          skills: [
            {
              id: "mt-skill-1",
              name: "internal-review",
              description: "Internal review skill",
              sourceId: "meituan",
              sourceLabel: "Meituan Skills",
              locator: "internal-review",
              requestedSkill: "",
              versions: [{ digest: "d-mt-1", createdAt: "2026-01-01T00:00:00.000Z" }],
              activeDigest: "d-mt-1",
              availableDigest: null,
              bindings: [
                {
                  id: "claude",
                  label: "Claude Code",
                  directory: "/tmp/claude/skills",
                  entryName: "internal-review",
                  status: "linked",
                },
              ],
              policy: "automatic",
              status: "ready",
              failure: null,
              checkedAt: "2026-01-02T00:00:00.000Z",
            },
            {
              id: "local-skill-1",
              name: "local-helper",
              description: "Local helper",
              sourceId: "local",
              sourceLabel: "Local import",
              locator: "/tmp/local-helper",
              requestedSkill: "",
              versions: [{ digest: "d-local-1", createdAt: "2026-01-01T00:00:00.000Z" }],
              activeDigest: "d-local-1",
              availableDigest: null,
              bindings: [],
              policy: "pinned",
              status: "ready",
              failure: null,
              checkedAt: null,
            },
            {
              id: "community-skill-1",
              name: "public-tool",
              description: "Community tool",
              sourceId: "community",
              sourceLabel: "GitHub",
              locator: "org/public-tool",
              requestedSkill: "public-tool",
              versions: [
                { digest: "d-pub-1", createdAt: "2026-01-01T00:00:00.000Z", label: "1.0.0" },
              ],
              activeDigest: "d-pub-1",
              availableDigest: "d-pub-2",
              bindings: [
                {
                  id: "directory:shared",
                  label: "Shared skills",
                  directory: "/tmp/.agents/skills",
                  status: "conflict",
                },
              ],
              policy: "notify",
              status: "ready",
              failure: null,
              checkedAt: "2026-01-03T00:00:00.000Z",
            },
          ],
        };
        const payload = yield* encodeCatalog(legacyCatalog);
        yield* sql`INSERT INTO skill_catalog (id, payload) VALUES (1, ${payload})`;

        const firstRun = yield* store.migrateLegacyCatalogIfNeeded(envA);
        expect(firstRun.migratedCount).toBe(3);

        const mtId = firstRun.legacyToSkillId.get("mt-skill-1")!;
        const localId = firstRun.legacyToSkillId.get("local-skill-1")!;
        const pubId = firstRun.legacyToSkillId.get("community-skill-1")!;

        const mtDef = yield* store.getDefinition(mtId);
        const localDef = yield* store.getDefinition(localId);
        const pubDef = yield* store.getDefinition(pubId);

        expect(mtDef?.propagation.value).toEqual({
          mode: "local-only",
          originEnvironmentId: envA,
        });
        expect(localDef?.propagation.value).toEqual({
          mode: "local-only",
          originEnvironmentId: envA,
        });
        expect(pubDef?.propagation.value).toEqual({ mode: "trusted-all" });
        expect(pubDef?.scope.value).toEqual({
          environments: { mode: "selected", ids: [envA] },
          tags: { mode: "all" },
        });
        expect(pubDef?.desiredRelease.value.digest).toBe("d-pub-1");
        expect(pubDef?.desiredRelease.value.versionLabel).toBe("1.0.0");

        const mtInst = yield* store.getInstallation(mtId);
        expect(mtInst?.cliExports).toEqual([
          {
            targetId: "claude",
            directory: "/tmp/claude/skills",
            entryName: "internal-review",
            exportedDigest: "d-mt-1",
            status: "exported",
          },
        ]);
        const pubInst = yield* store.getInstallation(pubId);
        expect(pubInst?.cliExports).toEqual([
          {
            targetId: "directory:shared",
            directory: "/tmp/.agents/skills",
            entryName: "public-tool",
            exportedDigest: null,
            status: "conflict",
          },
        ]);

        // Second migration call is a no-op and preserves existing definitions.
        const secondRun = yield* store.migrateLegacyCatalogIfNeeded(envA);
        expect(secondRun.migratedCount).toBe(0);
        expect(yield* store.listDefinitions).toHaveLength(3);

        // Legacy skill_catalog row stays completely untouched.
        const legacyRows = yield* sql<{ readonly payload: string }>`
          SELECT payload FROM skill_catalog WHERE id = 1
        `;
        expect(legacyRows[0]?.payload).toBe(payload);

        // Deleting a migrated skill (revocation) must never resurrect it after restart.
        yield* store.deleteInstallation(pubId);
        yield* store.deleteDefinition(pubId);
        const restarted = yield* SkillSyncStore.SkillSyncStore.pipe(
          Effect.provide(SkillSyncStore.layer),
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const postRestartRun = yield* restarted.migrateLegacyCatalogIfNeeded(envA);
        expect(postRestartRun.migratedCount).toBe(0);
        expect(yield* restarted.getDefinition(pubId)).toBeNull();
        expect(yield* restarted.listDefinitions).toHaveLength(2);
      }).pipe(Effect.provide(makeLayer)),
  );

  it.effect(
    "tracks revoked cleanup queue entries and clears them on explicit clear or live re-upsert",
    () =>
      Effect.gen(function* () {
        const store = yield* SkillSyncStore.SkillSyncStore;
        const revokedA = SkillId.make("revoked-a");
        const revokedB = SkillId.make("revoked-b");
        const revokedAt = IsoDateTime.make("2026-01-01T00:00:00.000Z");

        yield* store.markRevokedForCleanup(revokedB, revokedAt);
        yield* store.markRevokedForCleanup(revokedA, revokedAt);
        expect(yield* store.listRevokedCleanupSkillIds).toEqual([revokedA, revokedB]);

        yield* store.clearRevokedCleanup(revokedA);
        expect(yield* store.listRevokedCleanupSkillIds).toEqual([revokedB]);

        // Re-upserting a non-deleted definition clears any stale cleanup marker.
        const clock = yield* store.advanceClock(envA);
        yield* store.upsertDefinitions([sampleDefinition("revoked-b", clock)]);
        expect(yield* store.listRevokedCleanupSkillIds).toEqual([]);
      }).pipe(Effect.provide(makeLayer)),
  );
});
