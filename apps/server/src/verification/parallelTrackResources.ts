import { type VerificationAttemptId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { computeRepoKeyHash } from "./hash.ts";
import type { StoredRun, StoredTrack } from "./VerificationStore.ts";

// This runs in the same transaction that retires the tracks. Reclamation happens after commit.
export const registerTrackCleanups = Effect.fn("Verification.registerTrackCleanups")(function* (
  run: StoredRun,
  tracks: ReadonlyArray<StoredTrack>,
  keep: ReadonlySet<VerificationAttemptId>,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const rows = [];
  for (const track of tracks) {
    if (track.latestAttemptId && keep.has(track.latestAttemptId)) continue;
    rows.push({
      id: "track:" + track.trackId,
      run_id: run.id,
      kind: "track_thread",
      target_path: track.threadId,
      ref_name: null,
      created_at: now,
    });
  }
  const bindings = run.hostBindings ?? tracks.find((t) => t.hostBindings)?.hostBindings;
  for (const binding of bindings ?? []) {
    const hash = computeRepoKeyHash(binding.repoKey);
    for (let seq = keep.size ? 1 : 0; seq <= run.attemptCount; seq++) {
      if (Array.from(keep).some((id) => id === run.id + "-" + seq)) continue;
      const ref = `refs/t3/verification/${run.id}/${hash}/attempt-${seq}`;
      rows.push({
        id: "ref:" + ref,
        run_id: run.id,
        kind: "git_ref",
        target_path: binding.identity.commonDir,
        ref_name: ref,
        created_at: now,
      });
    }
  }
  if (rows.length)
    yield* sql`INSERT OR IGNORE INTO verification_resource_cleanups ${sql.insert([rows[0]!, ...rows.slice(1)])}`;
});

export const trackDetails = (tracks: ReadonlyArray<StoredTrack>) =>
  tracks.map(({ hostBindings: _bindings, participant, ...track }) => ({
    ...track,
    modelSelection: participant.modelSelection,
  }));
