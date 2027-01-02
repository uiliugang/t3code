import { ProviderInstanceId } from "./providerInstance.ts";
import { ThreadRepositoryTarget } from "./workspace.ts";
import * as Schema from "effect/Schema";
import {
  ThreadId,
  RunId,
  MessageId,
  GitRefName,
  NonBlankString,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { GitCommandError } from "./git.ts";
import { VcsError } from "./vcs.ts";

// An object id or HEAD, never an option-looking ref, since it is passed to git as a revision.
const ReviewMergeBase = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64}|HEAD)$/),
);

export const ReviewDiffChangeType = Schema.Literals([
  "change",
  "rename-pure",
  "rename-changed",
  "new",
  "deleted",
]);
export type ReviewDiffChangeType = typeof ReviewDiffChangeType.Type;

const ReviewDiffFileInput = Schema.Struct({
  path: Schema.NonEmptyString,
  previousPath: Schema.NullOr(Schema.NonEmptyString),
  sourceKind: Schema.Literals(["working-tree", "branch-range", "commit"]),
  // The preview's change type; the server still confirms a tracked path before relying on it.
  changeType: Schema.optionalKey(ReviewDiffChangeType),
});
export type ReviewDiffFileInput = typeof ReviewDiffFileInput.Type;

export const REVIEW_FILE_GROUP_LIMIT = 32;

export const ReviewDiffPreviewInput = Schema.Struct({
  cwd: NonBlankString,
  repositoryTarget: Schema.optional(ThreadRepositoryTarget),
  baseRef: Schema.optional(GitRefName),
  // A branch-range file read reuses its preview's merge base instead of resolving it again.
  mergeBase: Schema.optionalKey(ReviewMergeBase),
  commitSha: Schema.optional(TrimmedNonEmptyString),
  ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
  sourceKind: Schema.optionalKey(Schema.Literals(["working-tree", "branch-range"])),
  trackedOnly: Schema.optionalKey(Schema.Boolean),
  /** From a trackedOnly result, so the complete read adds only the untracked files. */
  completionToken: Schema.optionalKey(Schema.String),
  /** Opt into delta completion responses instead of resending tracked files. */
  completionDelta: Schema.optionalKey(Schema.Boolean),
  /** Attach per-file content fingerprints so patch caches survive unchanged refreshes. */
  includeFileFingerprints: Schema.optionalKey(Schema.Boolean),
  metadataOnly: Schema.optionalKey(Schema.Boolean),
  file: Schema.optionalKey(ReviewDiffFileInput),
  /**
   * Files of one comparison, answered with one source each. A file with no source in the answer
   * needs a read of its own. Send it only to a server with the `reviewFileGroups` capability:
   * others ignore it and diff everything.
   */
  files: Schema.optionalKey(
    Schema.Array(ReviewDiffFileInput).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(REVIEW_FILE_GROUP_LIMIT),
    ),
  ),
});
export type ReviewDiffPreviewInput = typeof ReviewDiffPreviewInput.Type;

export const ReviewBranchCommitsInput = Schema.Struct({
  cwd: NonBlankString,
  repositoryTarget: Schema.optional(ThreadRepositoryTarget),
  baseRef: Schema.optional(GitRefName),
});
export type ReviewBranchCommitsInput = typeof ReviewBranchCommitsInput.Type;

export const ReviewBranchCommitsResult = Schema.Struct({
  commits: Schema.Array(
    Schema.Struct({
      sha: Schema.String,
      subject: Schema.String,
      committedAt: Schema.String,
    }),
  ),
  truncated: Schema.Boolean,
});
export type ReviewBranchCommitsResult = typeof ReviewBranchCommitsResult.Type;

export const ReviewDiffPreviewSourceKind = Schema.Literals([
  "working-tree",
  "branch-range",
  "commit",
]);
export type ReviewDiffPreviewSourceKind = typeof ReviewDiffPreviewSourceKind.Type;

export const ReviewDiffFileStat = Schema.Struct({
  path: Schema.String,
  previousPath: Schema.NullOr(Schema.String),
  // Older servers omit it.
  changeType: Schema.optionalKey(ReviewDiffChangeType),
  additions: Schema.Number,
  deletions: Schema.Number,
  // Content identity for patch cache invalidation; present only when requested.
  fingerprint: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ReviewDiffFileStat = typeof ReviewDiffFileStat.Type;

export const ReviewDiffPreviewSource = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: ReviewDiffPreviewSourceKind,
  title: TrimmedNonEmptyString,
  commitSubject: Schema.optionalKey(TrimmedNonEmptyString),
  baseRef: Schema.NullOr(GitRefName),
  headRef: Schema.NullOr(GitRefName),
  // Branch-range only; older servers omit it.
  mergeBase: Schema.optionalKey(ReviewMergeBase),
  diff: Schema.String,
  diffHash: TrimmedNonEmptyString,
  truncated: Schema.Boolean,
  patchesDeferred: Schema.optionalKey(Schema.Boolean),
  files: Schema.optionalKey(Schema.Array(ReviewDiffFileStat)),
});
export type ReviewDiffPreviewSource = typeof ReviewDiffPreviewSource.Type;

export const ReviewDiffFileContentsInput = Schema.Struct({
  cwd: NonBlankString,
  repositoryTarget: Schema.optional(ThreadRepositoryTarget),
  sourceKind: ReviewDiffPreviewSourceKind,
  changeType: ReviewDiffChangeType,
  baseRef: Schema.NullOr(GitRefName),
  headRef: Schema.NullOr(GitRefName),
  oldPath: Schema.NonEmptyString,
  newPath: Schema.NonEmptyString,
});
export type ReviewDiffFileContentsInput = typeof ReviewDiffFileContentsInput.Type;

export const ReviewDiffFileContentsResult = Schema.Struct({
  oldContents: Schema.String,
  newContents: Schema.String,
});
export type ReviewDiffFileContentsResult = typeof ReviewDiffFileContentsResult.Type;

export const ReviewDiffPreviewResult = Schema.Struct({
  cwd: NonBlankString,
  repositoryTarget: Schema.optional(ThreadRepositoryTarget),
  generatedAt: Schema.DateTimeUtc,
  sources: Schema.Array(ReviewDiffPreviewSource),
  incomplete: Schema.optionalKey(Schema.Boolean),
  completionToken: Schema.optionalKey(Schema.String),
  completionMode: Schema.optionalKey(Schema.Literals(["unchanged", "append-files"])),
});
export type ReviewDiffPreviewResult = typeof ReviewDiffPreviewResult.Type;

export const ReviewDiffPreviewError = Schema.Union([VcsError, GitCommandError]);
export type ReviewDiffPreviewError = typeof ReviewDiffPreviewError.Type;

const ProvenanceSha = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
export const CodeProvenanceInput = Schema.Struct({
  cwd: NonBlankString,
  repositoryTarget: Schema.optional(ThreadRepositoryTarget),
  path: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
  startLine: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10000000 })),
  lines: Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(100),
  ),
  side: Schema.Literals(["file", "old", "new"]),
  version: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("workspace"),
      fingerprint: Schema.String.check(Schema.isMaxLength(100)),
    }),
    Schema.Struct({ kind: Schema.Literal("commit"), sha: ProvenanceSha }),
    Schema.Struct({ kind: Schema.Literal("working-tree") }),
    Schema.Struct({ kind: Schema.Literal("branch-range"), mergeBase: ProvenanceSha }),
    Schema.Struct({ kind: Schema.Literal("turn"), threadId: ThreadId, runId: RunId }),
  ]),
  blob: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{4,64}$/))),
  // Locator for recovering the selected lines without carrying their text: when present, `lines`
  // holds one empty placeholder per selected line and the server verifies the recovered lines
  // against this `fileContentRevision(JSON.stringify(lines))` digest.
  linesDigest: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(128), Schema.isPattern(/^\d+:[0-9a-f]{64}$/)),
  ),
});
export type CodeProvenanceInput = typeof CodeProvenanceInput.Type;

const ProvenanceSegment = Schema.Struct({
  start: Schema.Int,
  end: Schema.Int,
  sha: Schema.NullOr(ProvenanceSha),
  author: Schema.String,
  time: Schema.Number,
  title: Schema.String,
});
export type ProvenanceSegment = typeof ProvenanceSegment.Type;

const ProvenanceTurn = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  ordinal: Schema.Int,
  title: Schema.String,
  lines: Schema.Array(Schema.Int),
  patchLines: Schema.optionalKey(Schema.Array(Schema.Int)),
  patch: Schema.String,
  messages: Schema.Array(
    Schema.Struct({
      id: MessageId,
      role: Schema.String,
      text: Schema.String,
    }),
  ),
});
export type ProvenanceTurn = typeof ProvenanceTurn.Type;

export const CodeProvenanceResult = Schema.Struct({
  root: Schema.String,
  revision: Schema.String,
  stale: Schema.Boolean,
  incomplete: Schema.Boolean,
  segments: Schema.Array(ProvenanceSegment),
  turns: Schema.Array(ProvenanceTurn),
  // Per-evidence keys for local summary ciphertext. Never part of a citation or evidence digest.
  summaryKeys: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  // Returned only in recovery mode, after the recovered lines cover the complete requested range
  // and match the locator digest.
  verifiedLines: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(100),
    ),
  ),
});
export type CodeProvenanceResult = typeof CodeProvenanceResult.Type;

export const CodeProvenanceSummaryInput = Schema.Struct({
  selection: CodeProvenanceInput,
  threadId: ThreadId,
  runId: RunId,
  digest: TrimmedNonEmptyString,
  revision: ProvenanceSha,
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
});
export type CodeProvenanceSummaryInput = typeof CodeProvenanceSummaryInput.Type;
