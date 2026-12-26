import {
  advanceSkillClock,
  canonicalJsonDigest,
  defaultMarketplacePropagationForKind,
  IsoDateTime,
  ManagedSkill,
  maxSkillDefinitionClock,
  observeRemoteSkillClock,
  SkillDefinition,
  SkillId,
  SkillInstallation,
  SkillManagerError,
  SkillSource,
  type EnvironmentId,
  type SkillClock,
  type SkillSourceKind,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

const definitionCodec = Schema.fromJsonString(SkillDefinition);
const decodeDefinition = Schema.decodeUnknownEffect(definitionCodec);
const encodeDefinition = Schema.encodeEffect(definitionCodec);

const installationCodec = Schema.fromJsonString(SkillInstallation);
const decodeInstallation = Schema.decodeUnknownEffect(installationCodec);
const encodeInstallation = Schema.encodeEffect(installationCodec);

const LegacyCatalogSlice = Schema.Struct({
  sources: Schema.Array(SkillSource),
  skills: Schema.Array(ManagedSkill),
});
const decodeLegacyCatalogSlice = Schema.decodeUnknownEffect(
  Schema.fromJsonString(LegacyCatalogSlice),
);
const decodeIsoDateTimeOption = Schema.decodeUnknownOption(IsoDateTime);
const isSkillId = Schema.is(SkillId);
const isSkillManagerError = Schema.is(SkillManagerError);

interface HlcRow {
  readonly physical_ms: number | null;
  readonly logical: number | null;
  readonly legacy_catalog_migrated_at: string | null;
}

interface PayloadRow {
  readonly payload: string;
}

interface SkillIdRow {
  readonly skill_id: string;
}

const formatSortableClock = (clock: SkillClock): string =>
  `${String(clock.physicalMs).padStart(16, "0")}:${String(clock.logical).padStart(10, "0")}:${clock.environmentId}`;

const mapStorageError =
  (operation: string) =>
  (cause: unknown): SkillManagerError =>
    isSkillManagerError(cause) ? cause : new SkillManagerError({ operation, reason: "io", cause });

export function legacySkillIdToSkillId(legacyId: string): SkillId {
  if (isSkillId(legacyId)) return legacyId;
  return SkillId.make(`legacy-${canonicalJsonDigest(legacyId)}`);
}

const resolveLegacySourceKind = (
  legacy: ManagedSkill,
  source: SkillSource | undefined,
): SkillSourceKind => {
  if (source !== undefined) return source.kind;
  if (legacy.sourceId === "meituan") return "mtskills";
  if (legacy.sourceId === "local") return "local";
  return "skills";
};

const toIsoDateTimeOrFallback = (
  value: string | null | undefined,
  fallback: IsoDateTime,
): IsoDateTime => {
  if (!value) return fallback;
  const decoded = decodeIsoDateTimeOption(value);
  return decoded._tag === "Some" ? decoded.value : fallback;
};

export interface MigrateLegacyCatalogResult {
  readonly migratedCount: number;
  readonly legacyToSkillId: ReadonlyMap<string, SkillId>;
}

export class SkillSyncStore extends Context.Service<
  SkillSyncStore,
  {
    readonly listDefinitions: Effect.Effect<ReadonlyArray<SkillDefinition>, SkillManagerError>;
    readonly getDefinition: (
      skillId: SkillId,
    ) => Effect.Effect<SkillDefinition | null, SkillManagerError>;
    readonly upsertDefinitions: (
      definitions: ReadonlyArray<SkillDefinition>,
    ) => Effect.Effect<void, SkillManagerError>;
    readonly deleteDefinition: (skillId: SkillId) => Effect.Effect<void, SkillManagerError>;
    readonly listInstallations: Effect.Effect<ReadonlyArray<SkillInstallation>, SkillManagerError>;
    readonly getInstallation: (
      skillId: SkillId,
    ) => Effect.Effect<SkillInstallation | null, SkillManagerError>;
    readonly saveInstallation: (
      installation: SkillInstallation,
    ) => Effect.Effect<void, SkillManagerError>;
    readonly deleteInstallation: (skillId: SkillId) => Effect.Effect<void, SkillManagerError>;
    readonly advanceClock: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<SkillClock, SkillManagerError>;
    readonly observeClock: (
      remote: SkillClock,
      environmentId: EnvironmentId,
    ) => Effect.Effect<
      { readonly next: SkillClock; readonly clockSkewWarning: boolean },
      SkillManagerError
    >;
    readonly migrateLegacyCatalogIfNeeded: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<MigrateLegacyCatalogResult, SkillManagerError>;
    readonly listRevokedCleanupSkillIds: Effect.Effect<ReadonlyArray<SkillId>, SkillManagerError>;
    readonly markRevokedForCleanup: (
      skillId: SkillId,
      revokedAt: IsoDateTime,
    ) => Effect.Effect<void, SkillManagerError>;
    readonly clearRevokedCleanup: (skillId: SkillId) => Effect.Effect<void, SkillManagerError>;
  }
>()("t3/skills/SkillSyncStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const clockLock = Semaphore.makeUnsafe(1);

  // Transaction-internal helpers share the enclosing SkillSyncStore operation span.
  const readHlcRow = Effect.fnUntraced(function* () {
    const rows = yield* sql<HlcRow>`
      SELECT physical_ms, logical, legacy_catalog_migrated_at FROM skill_hlc_state WHERE id = 1
    `;
    return rows[0] ?? null;
  });

  const readHlcState = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const row = yield* readHlcRow();
    if (row === null || row.physical_ms === null || row.logical === null) return null;
    return {
      physicalMs: row.physical_ms,
      logical: row.logical,
      environmentId,
    } satisfies SkillClock;
  });

  const writeHlcState = Effect.fnUntraced(function* (clock: SkillClock) {
    yield* sql`
      INSERT INTO skill_hlc_state (id, physical_ms, logical)
      VALUES (1, ${clock.physicalMs}, ${clock.logical})
      ON CONFLICT(id) DO UPDATE SET
        physical_ms = excluded.physical_ms,
        logical = excluded.logical
    `;
  });

  const markLegacyCatalogMigrated = Effect.fnUntraced(function* (
    migratedAt: IsoDateTime,
    clock: SkillClock | null,
  ) {
    yield* sql`
      INSERT INTO skill_hlc_state (id, physical_ms, logical, legacy_catalog_migrated_at)
      VALUES (1, ${clock?.physicalMs ?? null}, ${clock?.logical ?? null}, ${migratedAt})
      ON CONFLICT(id) DO UPDATE SET
        physical_ms = COALESCE(excluded.physical_ms, skill_hlc_state.physical_ms),
        logical = COALESCE(excluded.logical, skill_hlc_state.logical),
        legacy_catalog_migrated_at = excluded.legacy_catalog_migrated_at
    `;
  });

  const upsertDefinitionInTx = Effect.fnUntraced(function* (definition: SkillDefinition) {
    const payload = yield* encodeDefinition(definition);
    const updatedClock = formatSortableClock(maxSkillDefinitionClock(definition));
    yield* sql`
      INSERT INTO skill_definitions (skill_id, payload, updated_clock)
      VALUES (${definition.id}, ${payload}, ${updatedClock})
      ON CONFLICT(skill_id) DO UPDATE SET
        payload = excluded.payload,
        updated_clock = excluded.updated_clock
    `;
    if (definition.deleted.value === null) {
      yield* sql`DELETE FROM skill_revoked_cleanup WHERE skill_id = ${definition.id}`;
    }
  });

  const saveInstallationInTx = Effect.fnUntraced(function* (installation: SkillInstallation) {
    const payload = yield* encodeInstallation(installation);
    yield* sql`
      INSERT INTO skill_installations (skill_id, payload)
      VALUES (${installation.skillId}, ${payload})
      ON CONFLICT(skill_id) DO UPDATE SET
        payload = excluded.payload
    `;
  });

  const listDefinitions = Effect.gen(function* () {
    const rows = yield* sql<PayloadRow>`
      SELECT payload FROM skill_definitions ORDER BY skill_id ASC
    `;
    return yield* Effect.forEach(rows, (row) => decodeDefinition(row.payload));
  }).pipe(
    Effect.withSpan("SkillSyncStore.listDefinitions"),
    Effect.mapError(mapStorageError("listDefinitions")),
  );

  const getDefinition = Effect.fn("SkillSyncStore.getDefinition")(
    function* (skillId: SkillId) {
      const rows = yield* sql<PayloadRow>`
        SELECT payload FROM skill_definitions WHERE skill_id = ${skillId}
      `;
      const row = rows[0];
      return row === undefined ? null : yield* decodeDefinition(row.payload);
    },
    Effect.mapError(mapStorageError("getDefinition")),
  );

  const upsertDefinitions = Effect.fn("SkillSyncStore.upsertDefinitions")(
    function* (definitions: ReadonlyArray<SkillDefinition>) {
      if (definitions.length === 0) return;
      yield* sql.withTransaction(
        Effect.forEach(definitions, upsertDefinitionInTx, { discard: true }),
      );
    },
    Effect.mapError(mapStorageError("upsertDefinitions")),
  );

  const deleteDefinition = Effect.fn("SkillSyncStore.deleteDefinition")(
    function* (skillId: SkillId) {
      yield* sql`DELETE FROM skill_definitions WHERE skill_id = ${skillId}`;
    },
    Effect.mapError(mapStorageError("deleteDefinition")),
  );

  const listInstallations = Effect.gen(function* () {
    const rows = yield* sql<PayloadRow>`
      SELECT payload FROM skill_installations ORDER BY skill_id ASC
    `;
    return yield* Effect.forEach(rows, (row) => decodeInstallation(row.payload));
  }).pipe(
    Effect.withSpan("SkillSyncStore.listInstallations"),
    Effect.mapError(mapStorageError("listInstallations")),
  );

  const getInstallation = Effect.fn("SkillSyncStore.getInstallation")(
    function* (skillId: SkillId) {
      const rows = yield* sql<PayloadRow>`
        SELECT payload FROM skill_installations WHERE skill_id = ${skillId}
      `;
      const row = rows[0];
      return row === undefined ? null : yield* decodeInstallation(row.payload);
    },
    Effect.mapError(mapStorageError("getInstallation")),
  );

  const saveInstallation = Effect.fn("SkillSyncStore.saveInstallation")(
    function* (installation: SkillInstallation) {
      yield* sql.withTransaction(saveInstallationInTx(installation));
    },
    Effect.mapError(mapStorageError("saveInstallation")),
  );

  const deleteInstallation = Effect.fn("SkillSyncStore.deleteInstallation")(
    function* (skillId: SkillId) {
      yield* sql`DELETE FROM skill_installations WHERE skill_id = ${skillId}`;
    },
    Effect.mapError(mapStorageError("deleteInstallation")),
  );

  const advanceClock = Effect.fn("SkillSyncStore.advanceClock")(
    function* (environmentId: EnvironmentId) {
      return yield* clockLock.withPermits(1)(
        sql.withTransaction(
          Effect.gen(function* () {
            const last = yield* readHlcState(environmentId);
            const nowMs = yield* Clock.currentTimeMillis;
            const next = advanceSkillClock(last, nowMs, environmentId);
            yield* writeHlcState(next);
            return next;
          }),
        ),
      );
    },
    Effect.mapError(mapStorageError("advanceClock")),
  );

  const observeClock = Effect.fn("SkillSyncStore.observeClock")(
    function* (remote: SkillClock, environmentId: EnvironmentId) {
      return yield* clockLock.withPermits(1)(
        sql.withTransaction(
          Effect.gen(function* () {
            const last = yield* readHlcState(environmentId);
            const nowMs = yield* Clock.currentTimeMillis;
            const result = observeRemoteSkillClock(last, remote, nowMs, environmentId);
            if (result.clockSkewWarning) {
              yield* Effect.logWarning(
                "SkillSyncStore rejected remote HLC physical time exceeding 24h clock skew",
              ).pipe(
                Effect.annotateLogs({
                  event: "clock-skew-warning",
                  remoteEnvironmentId: remote.environmentId,
                  remotePhysicalMs: remote.physicalMs,
                  localNowMs: nowMs,
                }),
              );
              return result;
            }
            yield* writeHlcState(result.next);
            return result;
          }),
        ),
      );
    },
    Effect.mapError(mapStorageError("observeClock")),
  );

  const migrateLegacyCatalogIfNeeded = Effect.fn("SkillSyncStore.migrateLegacyCatalogIfNeeded")(
    function* (environmentId: EnvironmentId) {
      return yield* clockLock.withPermits(1)(
        sql.withTransaction(
          Effect.gen(function* () {
            const hlcRow = yield* readHlcRow();
            if (hlcRow !== null && hlcRow.legacy_catalog_migrated_at !== null) {
              return { migratedCount: 0, legacyToSkillId: new Map<string, SkillId>() };
            }

            const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
            const legacyRows = yield* sql<PayloadRow>`
              SELECT payload FROM skill_catalog WHERE id = 1
            `;
            const legacyRow = legacyRows[0];
            if (legacyRow === undefined) {
              yield* markLegacyCatalogMigrated(nowIso, null);
              return { migratedCount: 0, legacyToSkillId: new Map<string, SkillId>() };
            }
            const legacyCatalog = yield* decodeLegacyCatalogSlice(legacyRow.payload);
            const existingRows = yield* sql<SkillIdRow>`
              SELECT skill_id FROM skill_definitions
            `;
            const existingIds = new Set(existingRows.map((row) => row.skill_id));
            const legacyToSkillId = new Map<string, SkillId>();

            let lastClock = yield* readHlcState(environmentId);
            const nowMs = yield* Clock.currentTimeMillis;
            let migratedCount = 0;

            for (const legacy of legacyCatalog.skills) {
              const skillId = legacySkillIdToSkillId(legacy.id);
              legacyToSkillId.set(legacy.id, skillId);
              if (existingIds.has(skillId)) continue;

              const digest =
                legacy.activeDigest ?? legacy.versions.at(-1)?.digest ?? legacy.availableDigest;
              if (!digest) continue;

              const nextClock = advanceSkillClock(lastClock, nowMs, environmentId);
              lastClock = nextClock;

              const source = legacyCatalog.sources.find((entry) => entry.id === legacy.sourceId);
              const sourceKind = resolveLegacySourceKind(legacy, source);
              const isLocalOnly =
                legacy.sourceId === "meituan" ||
                legacy.sourceId === "local" ||
                defaultMarketplacePropagationForKind(sourceKind) === "local-only" ||
                legacy.snapshotOnly === true;

              const matchingVersion = legacy.versions.find((entry) => entry.digest === digest);
              const createdAt = toIsoDateTimeOrFallback(
                legacy.versions[0]?.createdAt ?? legacy.checkedAt,
                nowIso,
              );

              const definition: SkillDefinition = {
                id: skillId,
                createdAt,
                createdByEnvironmentId: environmentId,
                meta: {
                  value: {
                    name: legacy.name,
                    description: legacy.description,
                    source: {
                      kind: sourceKind,
                      sourceId: legacy.sourceId,
                      locator: legacy.locator,
                      requestedSkill: legacy.requestedSkill,
                      ...(source?.registry ? { registry: source.registry } : {}),
                    },
                    policy: legacy.policy,
                  },
                  clock: nextClock,
                },
                desiredRelease: {
                  value: {
                    digest,
                    ...(matchingVersion?.label ? { versionLabel: matchingVersion.label } : {}),
                    changeKind: "manual",
                    updatedByEnvironmentId: environmentId,
                  },
                  clock: nextClock,
                },
                propagation: {
                  value: isLocalOnly
                    ? { mode: "local-only", originEnvironmentId: environmentId }
                    : { mode: "trusted-all" },
                  clock: nextClock,
                },
                scope: {
                  value: {
                    environments: { mode: "selected", ids: [environmentId] },
                    tags: { mode: "all" },
                  },
                  clock: nextClock,
                },
                deleted: {
                  value: null,
                  clock: nextClock,
                },
              };

              const localVersions = Array.from(
                new Set([
                  ...legacy.versions.map((entry) => entry.digest),
                  ...(legacy.activeDigest ? [legacy.activeDigest] : []),
                ]),
              );
              const installationStatus: SkillInstallation["status"] =
                legacy.activeDigest !== null
                  ? legacy.failureReason === "local-changes"
                    ? "local-modified"
                    : legacy.status === "failed"
                      ? "failed"
                      : "installed"
                  : legacy.status === "fetching"
                    ? "downloading"
                    : legacy.status === "failed"
                      ? "failed"
                      : "waiting-transfer";

              const installation: SkillInstallation = {
                skillId,
                environmentId,
                installedDigest: legacy.activeDigest,
                actualDigest: legacy.activeDigest,
                availableUpstreamDigest: legacy.availableDigest,
                status: installationStatus,
                failureReason: legacy.failureReason ?? null,
                failureDetail: legacy.failure,
                localVersions,
                cliExports: legacy.bindings.map((binding) => ({
                  targetId: binding.id,
                  directory: binding.directory,
                  entryName: binding.entryName ?? legacy.name,
                  exportedDigest: binding.status === "linked" ? legacy.activeDigest : null,
                  status:
                    binding.status === "linked"
                      ? ("exported" as const)
                      : binding.status === "conflict"
                        ? ("conflict" as const)
                        : ("disabled" as const),
                })),
                lastSyncedAt: legacy.checkedAt
                  ? toIsoDateTimeOrFallback(legacy.checkedAt, nowIso)
                  : null,
              };

              yield* upsertDefinitionInTx(definition);
              yield* saveInstallationInTx(installation);
              existingIds.add(skillId);
              migratedCount += 1;
            }

            yield* markLegacyCatalogMigrated(nowIso, migratedCount > 0 ? lastClock : null);

            return { migratedCount, legacyToSkillId } satisfies MigrateLegacyCatalogResult;
          }),
        ),
      );
    },
    Effect.mapError(mapStorageError("migrateLegacyCatalogIfNeeded")),
  );

  const listRevokedCleanupSkillIds = Effect.gen(function* () {
    const rows = yield* sql<SkillIdRow>`
      SELECT skill_id FROM skill_revoked_cleanup ORDER BY skill_id ASC
    `;
    return rows.map((row) => SkillId.make(row.skill_id));
  }).pipe(
    Effect.withSpan("SkillSyncStore.listRevokedCleanupSkillIds"),
    Effect.mapError(mapStorageError("listRevokedCleanupSkillIds")),
  );

  const markRevokedForCleanup = Effect.fn("SkillSyncStore.markRevokedForCleanup")(
    function* (skillId: SkillId, revokedAt: IsoDateTime) {
      yield* sql`
        INSERT INTO skill_revoked_cleanup (skill_id, revoked_at)
        VALUES (${skillId}, ${revokedAt})
        ON CONFLICT(skill_id) DO UPDATE SET
          revoked_at = excluded.revoked_at
      `;
    },
    Effect.mapError(mapStorageError("markRevokedForCleanup")),
  );

  const clearRevokedCleanup = Effect.fn("SkillSyncStore.clearRevokedCleanup")(
    function* (skillId: SkillId) {
      yield* sql`DELETE FROM skill_revoked_cleanup WHERE skill_id = ${skillId}`;
    },
    Effect.mapError(mapStorageError("clearRevokedCleanup")),
  );

  return SkillSyncStore.of({
    listDefinitions,
    getDefinition,
    upsertDefinitions,
    deleteDefinition,
    listInstallations,
    getInstallation,
    saveInstallation,
    deleteInstallation,
    advanceClock,
    observeClock,
    migrateLegacyCatalogIfNeeded,
    listRevokedCleanupSkillIds,
    markRevokedForCleanup,
    clearRevokedCleanup,
  });
});

export const layer = Layer.effect(SkillSyncStore, make);
