import {
  CommandId,
  RunId,
  VerificationError,
  VerificationRepoSnapshot,
  VerificationRepoTrack,
  type VerificationRunId,
  WorkItemParticipant,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isVerificationError } from "./VerificationCommandApprovals.ts";

const Track = Schema.Struct({
  ...VerificationRepoTrack.fields,
  launchCommandId: CommandId,
  participant: Schema.fromJsonString(WorkItemParticipant),
  executorRunId: Schema.NullOr(RunId),
  latestSnapshot: Schema.NullOr(Schema.fromJsonString(VerificationRepoSnapshot)),
  assembly: Schema.Int,
  failures: Schema.Int,
  feedback: Schema.NullOr(Schema.String),
}).pipe(
  Schema.encodeKeys({
    repoKey: "repo_key",
    threadId: "thread_id",
    attemptCount: "attempt_count",
    launchCommandId: "launch_command_id",
    participant: "participant_json",
    executorRunId: "executor_run_id",
    latestSnapshot: "latest_snapshot_json",
  }),
);
export type RepoTrack = typeof Track.Type;
const decode = Schema.decodeUnknownEffect(Track);
const encode = Schema.encodeEffect(Track);
const failed = (cause: unknown) =>
  isVerificationError(cause)
    ? cause
    : new VerificationError({
        code: "persistence",
        message: "Could not persist verification repository tracks.",
        cause,
      });
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const list = Effect.fn("VerificationRepoTrackStore.list")(function* (id: VerificationRunId) {
    const rows =
      yield* sql`SELECT * FROM verification_repo_tracks WHERE run_id = ${id} ORDER BY repo_key`;
    return yield* Effect.forEach(rows, (row) => decode(row));
  }, Effect.mapError(failed));
  const insert = Effect.fn("VerificationRepoTrackStore.insert")(function* (
    id: VerificationRunId,
    tracks: readonly RepoTrack[],
  ) {
    const updated_at = yield* now;
    const records = yield* Effect.forEach(tracks, (track) => encode(track));
    for (const row of records)
      yield* sql`INSERT INTO verification_repo_tracks ${sql.insert({ ...row, run_id: id, updated_at })}`;
  }, Effect.mapError(failed));
  const update = Effect.fn("VerificationRepoTrackStore.update")(function* (
    run: { id: VerificationRunId; version: number; status: string },
    track: RepoTrack,
  ) {
    const record = yield* encode(track);
    const [row] = yield* sql`
      UPDATE verification_repo_tracks SET ${sql.update({ ...record, updated_at: yield* now }, ["repo_key"])}
      WHERE run_id=${run.id} AND repo_key=${track.repoKey}
        AND EXISTS (SELECT 1 FROM verification_runs WHERE id=${run.id} AND version=${run.version} AND status=${run.status})
      RETURNING repo_key`;
    if (!row)
      return yield* new VerificationError({
        code: "conflict",
        message: "Verification run changed.",
      });
    return track;
  }, Effect.mapError(failed));
  return { list, insert, update };
});
