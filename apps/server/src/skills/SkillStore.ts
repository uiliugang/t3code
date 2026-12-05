import { SkillCatalog, SkillJob } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

// Older builds embedded jobs in the catalog payload and encoded a pending configure job as
// `cancelled` plus `pendingLocationStatus`, so both shapes still have to decode.
const StoredSkillJob = Schema.Struct({
  ...SkillJob.fields,
  pendingLocationStatus: Schema.optionalKey(Schema.Literals(["queued", "running", "waiting"])),
});
const StoredSkillCatalog = Schema.Struct({
  ...SkillCatalog.fields,
  jobs: Schema.optionalKey(Schema.Array(StoredSkillJob)),
});

const storedCatalogCodec = Schema.fromJsonString(StoredSkillCatalog);
const decodeStoredCatalog = Schema.decodeUnknownEffect(storedCatalogCodec);
const encodeStoredCatalog = Schema.encodeEffect(storedCatalogCodec);
const jobCodec = Schema.fromJsonString(SkillJob);
const decodeJob = Schema.decodeUnknownEffect(jobCodec);
const encodeJob = Schema.encodeEffect(jobCodec);

const PENDING_STATUSES: ReadonlySet<SkillJob["status"]> = new Set(["queued", "running", "waiting"]);
const MAX_TERMINAL_JOBS = 100;

const isPending = (status: SkillJob["status"]) => PENDING_STATUSES.has(status);

const toJob = ({ pendingLocationStatus, ...job }: typeof StoredSkillJob.Type): SkillJob => {
  const input = job.input;
  if (input.type !== "configure" || !input.locationChange) return job;
  return {
    ...job,
    input: { type: "configure", id: input.id, locationChange: input.locationChange },
    status: pendingLocationStatus ?? job.status,
  };
};

const withoutJobs = (catalog: SkillCatalog): SkillCatalog => {
  const { jobs: _jobs, ...rest } = catalog;
  return rest;
};

export const makeSkillStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const load = Effect.fn("SkillStore.load")(function* (initial: SkillCatalog) {
    const stored = yield* sql<{ readonly payload: string }>`
      SELECT payload FROM skill_catalog WHERE id = 1
    `;
    const decoded = stored[0] ? yield* decodeStoredCatalog(stored[0].payload) : undefined;
    const legacyJobs = decoded?.jobs ?? [];
    const base = decoded ? withoutJobs(decoded) : initial;

    if (legacyJobs.length > 0) {
      // Move the embedded jobs out of the catalog payload so older runtimes can keep decoding it.
      const payload = yield* encodeStoredCatalog(withoutJobs(base));
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const storedJob of legacyJobs) {
            const job = toJob(storedJob);
            const encoded = yield* encodeJob(job);
            yield* sql`
              INSERT OR IGNORE INTO skill_jobs (id, status, skill_id, created_at, finished_at, payload)
              VALUES (
                ${job.id},
                ${job.status},
                ${job.skillId ?? null},
                ${job.createdAt},
                ${job.finishedAt},
                ${encoded}
              )
            `;
          }
          yield* sql`UPDATE skill_catalog SET payload = ${payload} WHERE id = 1`;
        }),
      );
    }

    const rows = yield* sql<{ readonly payload: string }>`
      SELECT payload FROM skill_jobs ORDER BY seq ASC
    `;
    const jobs = yield* Effect.forEach(rows, (row) => decodeJob(row.payload));
    return { ...base, jobs } satisfies SkillCatalog;
  });

  const saveCatalog = Effect.fn("SkillStore.saveCatalog")(function* (catalog: SkillCatalog) {
    const payload = yield* encodeStoredCatalog(withoutJobs(catalog));
    yield* sql`
      INSERT INTO skill_catalog (id, payload) VALUES (1, ${payload})
      ON CONFLICT(id) DO UPDATE SET payload = excluded.payload
    `;
  });

  const saveJobs = Effect.fn("SkillStore.saveJobs")(function* (jobs: ReadonlyArray<SkillJob>) {
    const terminalKeptIds = new Set(
      jobs
        .filter((job) => !isPending(job.status))
        .slice(-MAX_TERMINAL_JOBS)
        .map((job) => job.id),
    );
    const retained = jobs.filter((job) => isPending(job.status) || terminalKeptIds.has(job.id));
    const retainedIds = new Set(retained.map((job) => job.id));
    const pruned = jobs.filter((job) => !retainedIds.has(job.id));

    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const job of retained) {
          const payload = yield* encodeJob(job);
          yield* sql`
            INSERT INTO skill_jobs (id, status, skill_id, created_at, finished_at, payload)
            VALUES (
              ${job.id},
              ${job.status},
              ${job.skillId ?? null},
              ${job.createdAt},
              ${job.finishedAt},
              ${payload}
            )
            ON CONFLICT(id) DO UPDATE SET
              status = excluded.status,
              skill_id = excluded.skill_id,
              finished_at = excluded.finished_at,
              payload = excluded.payload
          `;
        }
        yield* retained.length === 0
          ? sql`DELETE FROM skill_jobs`
          : sql`DELETE FROM skill_jobs WHERE id NOT IN ${sql.in(retained.map((job) => job.id))}`;
      }),
    );

    return { retained, pruned } as const;
  });

  return { load, saveCatalog, saveJobs };
});

export type SkillStore = Effect.Success<typeof makeSkillStore>;
