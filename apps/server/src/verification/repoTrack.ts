import { MessageId, type VerificationStartInput } from "@t3tools/contracts";
import type { RepoTrack } from "./VerificationRepoTrackStore.ts";
import type { StoredRun } from "./VerificationStore.ts";

export function validAssignment({
  spec,
  participant,
  repoParticipants,
  tracks,
}: VerificationStartInput) {
  if (spec.blindReview?.enabled && (tracks || repoParticipants || spec.optimization)) return false;
  if (tracks)
    return (
      !repoParticipants &&
      !participant &&
      !spec.optimization &&
      tracks.participants.length <= spec.budget.maxAttempts
    );
  if (!repoParticipants) return !!participant;
  const writable = spec.repositories.filter((r) => !r.readOnly);
  return (
    !spec.optimization &&
    !participant &&
    writable.length > 0 &&
    Object.keys(repoParticipants).length === writable.length &&
    writable.every((r) => Object.hasOwn(repoParticipants, r.repoKey))
  );
}

export function asTrackRun(parent: StoredRun, track: RepoTrack): StoredRun {
  // Read-only inputs get one isolated checkout and no writer. Their diffs are still guarded.
  const include = (repo: { repoKey: string }) =>
    repo.repoKey === track.repoKey ||
    (parent.repoTracks?.[0]?.repoKey === track.repoKey &&
      parent.frozenSpec.repositories.some((r) => r.readOnly && r.repoKey === repo.repoKey));
  const { repoTracks: _tracks, ...run } = parent;
  return {
    ...run,
    threadId: track.threadId,
    participant: track.participant,
    launchCommandId: track.launchCommandId,
    initialMessageId: MessageId.make(
      `verification:${parent.id}:${track.threadId}:${Math.max(1, track.attemptCount)}`,
    ),
    executorRunId: track.executorRunId,
    attemptCount: 0,
    hostBindings: parent.hostBindings?.filter(include) ?? null,
    baselineManifest: parent.baselineManifest && {
      ...parent.baselineManifest,
      repoSnapshots: parent.baselineManifest.repoSnapshots.filter(include),
    },
    frozenSpec: {
      ...parent.frozenSpec,
      repositories: parent.frozenSpec.repositories.filter(include),
      requireChanges: false,
    },
  };
}

export function executionRuns(parent: StoredRun) {
  return parent.repoTracks?.map((track) => asTrackRun(parent, track)) ?? [parent];
}
