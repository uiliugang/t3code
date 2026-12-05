import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { SkillCatalog, SkillJob } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";
import { makeSkillStore } from "./SkillStore.ts";

const layer = Layer.merge(Sqlite.layerMemory, NodeServices.layer);
const initial: SkillCatalog = {
  lastFailure: null,
  sources: [],
  skills: [],
  customTargets: [],
};

const isPending = (status: SkillJob["status"]) =>
  status === "queued" || status === "running" || status === "waiting";

const job = (id: string, status: SkillJob["status"]): SkillJob => ({
  id,
  input: { type: "check", id: "alpha" },
  origin: "user",
  status,
  createdAt: "2026-01-01T00:00:00.000Z",
  finishedAt: isPending(status) ? null : "2026-01-01T00:00:01.000Z",
  reason: null,
});

const StoredJob = Schema.Struct({
  ...SkillJob.fields,
  pendingLocationStatus: Schema.optionalKey(Schema.Literals(["queued", "running", "waiting"])),
});
const StoredCatalog = Schema.Struct({
  ...SkillCatalog.fields,
  jobs: Schema.optionalKey(Schema.Array(StoredJob)),
});
const encodeStoredCatalog = Schema.encodeEffect(Schema.fromJsonString(StoredCatalog));
const decodeCatalog = Schema.decodeUnknownEffect(Schema.fromJsonString(SkillCatalog));
const decodeJob = Schema.decodeUnknownEffect(Schema.fromJsonString(SkillJob));

it.effect("loads the initial catalog with an empty job list", () =>
  Effect.gen(function* () {
    const store = yield* makeSkillStore;
    const catalog = yield* store.load(initial);
    expect(catalog).toEqual({ ...initial, jobs: [] });
  }).pipe(Effect.provide(layer)),
);

it.effect("saveCatalog never embeds jobs in the skill_catalog payload", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* makeSkillStore;
    yield* store.saveCatalog({ ...initial, jobs: [job("j1", "completed")] });

    const rows = yield* sql<{ readonly payload: string }>`
      SELECT payload FROM skill_catalog WHERE id = 1
    `;
    const payload = rows[0]?.payload;
    expect(payload).toBeDefined();
    expect(payload).not.toContain('"jobs"');

    const decoded = yield* decodeCatalog(payload!);
    expect(decoded.jobs).toBeUndefined();
    expect((yield* store.load(initial)).jobs).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect("saveJobs retains every pending job and only the last 100 terminal jobs", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* makeSkillStore;
    const terminal = Array.from({ length: 150 }, (_, index) => job(`t${index}`, "completed"));
    const pending = [job("p0", "queued"), job("p1", "running"), job("p2", "waiting")];

    const saved = yield* store.saveJobs([...terminal, ...pending]);
    expect(saved.retained.map((entry) => entry.id)).toEqual([
      ...terminal.slice(-100).map((entry) => entry.id),
      "p0",
      "p1",
      "p2",
    ]);
    expect(saved.pruned.map((entry) => entry.id)).toEqual(
      Array.from({ length: 50 }, (_, index) => `t${index}`),
    );

    const rows = yield* sql<{ readonly id: string }>`
      SELECT id FROM skill_jobs ORDER BY seq ASC
    `;
    expect(rows.map((row) => row.id)).toEqual(saved.retained.map((entry) => entry.id));

    const updated: SkillJob = { ...job("t149", "failed"), reason: "network" };
    const afterUpdate = yield* store.saveJobs([
      ...saved.retained.map((entry) => (entry.id === "t149" ? updated : entry)),
      job("latest-failed", "failed"),
    ]);
    // Chronological order is preserved even when pending jobs precede newer terminal jobs.
    expect(afterUpdate.retained.slice(-4).map((entry) => entry.id)).toEqual([
      "p0",
      "p1",
      "p2",
      "latest-failed",
    ]);
    expect((yield* store.load(initial)).jobs?.slice(-4).map((entry) => entry.id)).toEqual([
      "p0",
      "p1",
      "p2",
      "latest-failed",
    ]);

    const [stored] = yield* sql<{ readonly status: string; readonly payload: string }>`
      SELECT status, payload FROM skill_jobs WHERE id = 't149'
    `;
    expect(stored?.status).toBe("failed");
    expect((yield* decodeJob(stored!.payload)).reason).toBe("network");
  }).pipe(Effect.provide(layer)),
);

it.effect("migrates legacy catalog jobs into skill_jobs and compacts the catalog payload", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const legacyJob = {
      id: "legacy-configure",
      input: {
        type: "configure" as const,
        id: "alpha",
        policy: "automatic" as const,
        targetIds: [] as ReadonlyArray<string>,
        locationChange: { mode: "add" as const, directories: ["/tmp/skills"] },
      },
      origin: "user" as const,
      status: "cancelled" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      finishedAt: null,
      reason: null,
      pendingLocationStatus: "running" as const,
    };
    const payload = yield* encodeStoredCatalog({ ...initial, jobs: [legacyJob] });
    yield* sql`
      INSERT INTO skill_catalog (id, payload) VALUES (1, ${payload})
      ON CONFLICT(id) DO UPDATE SET payload = excluded.payload
    `;

    const expected: SkillJob = {
      id: "legacy-configure",
      input: { type: "configure", id: "alpha", locationChange: legacyJob.input.locationChange },
      origin: "user",
      status: "running",
      createdAt: "2026-01-01T00:00:00.000Z",
      finishedAt: null,
      reason: null,
    };
    const store = yield* makeSkillStore;
    const first = yield* store.load(initial);
    expect(first.jobs).toEqual([expected]);
    expect("pendingLocationStatus" in first.jobs![0]!).toBe(false);

    const catalogRows = yield* sql<{ readonly payload: string }>`
      SELECT payload FROM skill_catalog WHERE id = 1
    `;
    const decoded = yield* decodeCatalog(catalogRows[0]!.payload);
    expect(decoded.jobs).toBeUndefined();

    const counts = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM skill_jobs
    `;
    expect(counts[0]?.count).toBe(1);

    // Loading again must not duplicate the migrated jobs.
    const second = yield* store.load(initial);
    expect(second.jobs).toEqual(first.jobs);
  }).pipe(Effect.provide(layer)),
);
