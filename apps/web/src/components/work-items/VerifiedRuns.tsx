import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  AuthFilesystemReadScope,
  CommandId,
  type EnvironmentId,
  type WorkItem,
  type WorkItemVerificationSummary,
} from "@t3tools/contracts";
import {
  supportsVerifiedRuns,
  verificationBadge,
  verificationStatus,
  verificationTrackDetails,
  verificationProgress,
  verificationActions,
  verificationActionLabels,
  verificationDiagnosticLabel,
  verificationReason,
  verificationReview,
  verificationCheckStatus,
  verificationRepositoryGroups,
  verificationLogTarget,
  prepareVerificationCommandRetry,
} from "@t3tools/client-runtime/work-item";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";
import { randomUUID } from "../../lib/utils";
import { serverEnvironment as rpc } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { ConfigureVerification } from "./VerificationForm";

export function VerifiedRuns({
  environmentId,
  item,
  trackId,
  selectTrack,
}: {
  trackId: string | undefined;
  selectTrack: (id: string) => void;
  environmentId: EnvironmentId;
  item: WorkItem;
}) {
  const config = useAtomValue(rpc.configValueAtom(environmentId));
  const gt = useGT();
  if (!supportsVerifiedRuns(config?.environment?.capabilities)) return null;
  const review = verificationReview(item, trackId);
  const evidence = item.submission?.verificationEvidence;
  if (!item.verification && !evidence && !review.canStart) return null;
  return (
    <section className="space-y-3 border-t border-border/60 pt-3 text-xs">
      <h3 className="text-sm font-medium">{gt`Verified Runs`}</h3>
      {item.verification ? (
        <RunDetails
          key={JSON.stringify([environmentId, item.verification.runId])}
          environmentId={environmentId}
          summary={item.verification}
          parent={review.reverifyParent}
          accepted={!!evidence?.acceptedBundleSha && evidence.runId === item.verification.runId}
          trackId={trackId}
          selectTrack={evidence?.requiresTrackSelection ? selectTrack : undefined}
        />
      ) : null}
      {evidence && !evidence.requiresTrackSelection ? (
        <div className="space-y-1 rounded-md bg-muted/50 p-3 break-all">
          <p className="font-medium">
            {gt`Host verification`} · {new Date(evidence.verifiedAt).toLocaleString()}
          </p>
          <p data-privacy="title">
            {gt`Specification`} <code>{evidence.specHash.slice(0, 12)}</code> · {gt`Candidate`}{" "}
            <code>{evidence.manifest.candidateBundleSha.slice(0, 12)}</code>
          </p>
          {evidence.manifest.repoSnapshots.map((repo) => (
            <p data-privacy="title" key={repo.repoKey}>
              <strong>{repo.repoKey}</strong> · {gt`Baseline`}{" "}
              <code>{repo.baselineTreeSha.slice(0, 8)}</code> → {gt`Candidate`}{" "}
              <code>{repo.candidateTreeSha.slice(0, 8)}</code>
              {repo.branch !== undefined ? (
                <span className="block">
                  {repo.branch ?? gt`Detached HEAD`} · {gt`Base commit`}{" "}
                  <code>{repo.baseCommitSha}</code> → {gt`Candidate commit`}{" "}
                  <code>{repo.candidateCommitSha}</code>
                </span>
              ) : null}
              <code className="block text-muted-foreground">{repo.checkpointRef}</code>
            </p>
          ))}
        </div>
      ) : null}
      {review.canStart ? (
        <ConfigureVerification
          key={JSON.stringify([environmentId, item.projectId, item.id, item.specRevision])}
          environmentId={environmentId}
          item={item}
        />
      ) : null}
    </section>
  );
}

function RunDetails({
  environmentId,
  summary,
  parent,
  accepted,
  trackId,
  selectTrack,
}: {
  environmentId: EnvironmentId;
  summary: WorkItemVerificationSummary;
  trackId: string | undefined;
  selectTrack: ((id: string) => void) | undefined;
  accepted: boolean;
  parent: WorkItemVerificationSummary["runId"] | undefined;
}) {
  const m = useMessages();
  const gt = useGT();
  const navigate = useNavigate();
  const target = { environmentId, input: { runId: summary.runId } };
  const live = useEnvironmentQuery(rpc.verificationRun(target));
  const run = live.data?.run;
  const canReadTrees = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const [checkTrees, setCheckTrees] = useState(false);
  const preflight = useEnvironmentQuery(
    checkTrees && accepted && run?.repoTracks && canReadTrees
      ? rpc.verificationGetRun({
          environmentId,
          input: { runId: summary.runId, checkAcceptedTrees: true },
        })
      : null,
  );
  const drift = preflight.data?.driftedRepoKeys;
  const attempts = useEnvironmentQuery(run ? rpc.verificationAttempts(target) : null);
  const trackRun = useEnvironmentQuery(
    parent && parent !== summary.runId && selectTrack
      ? rpc.verificationRun({ environmentId, input: { runId: parent } })
      : null,
  );
  const trackAttempts = useEnvironmentQuery(
    trackRun.data
      ? rpc.verificationAttempts({ environmentId, input: { runId: trackRun.data.run.id } })
      : null,
  );
  const tracks = verificationTrackDetails(
    trackRun.data?.run ?? run,
    trackAttempts.data?.attempts ?? attempts.data?.attempts,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revoked, setRevoked] = useState(false);
  const retryCommands = useRef(new Map<string, CommandId>());
  const pause = useAtomCommand(rpc.verificationPause);
  const resume = useAtomCommand(rpc.verificationResume);
  const stop = useAtomCommand(rpc.verificationCancel);
  const reverify = useAtomCommand(rpc.verificationReverify);
  const revoke = useAtomCommand(rpc.verificationRevokeSpec);
  const allowed = useAtomValue(rpc.verificationPermissions(environmentId));
  const canRevoke = useAtomValue(rpc.verificationRevokeSpec.permissionAtom(environmentId));
  const perform = async (request: ReturnType<typeof pause>, retryKey?: string) => {
    setBusy(true);
    const response = await request;
    setBusy(false);
    if (
      retryKey !== undefined &&
      !(response._tag === "Failure" && isAtomCommandOutcomeUnknown(response))
    )
      retryCommands.current.delete(retryKey);
    setError(response._tag === "Failure" ? String(squashAtomCommandFailure(response)) : "");
    if (response._tag === "Failure") live.refresh();
  };
  const { status, attemptCount, threadId, reason, stale } = verificationProgress(summary, run);
  const badge = verificationBadge({ ...summary, status, stale: Boolean(stale) });
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={badge.variant}>{m(badge.label)}</Badge>
        <span className="tabular-nums">
          {attemptCount} / {summary.maxAttempts}
        </span>
        {reason ? (
          <span>
            {m(verificationReason[reason])} · <code>{reason}</code>
          </span>
        ) : null}
      </div>
      {run?.pauseMessage ? (
        <p data-privacy="message" className="break-words">
          {verificationDiagnosticLabel(run.pauseMessage, m)}
        </p>
      ) : null}
      {stale ? (
        <p role="alert" className="font-medium text-destructive">
          {m(verificationReason[stale])}
        </p>
      ) : null}
      {error || live.error || attempts.error ? (
        <p data-privacy="message" role="alert">
          {error || live.error || attempts.error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {run
          ? verificationActions(run).map((input) => (
              <Button
                key={input.action}
                size="sm"
                variant="outline"
                disabled={busy || !allowed[input.action]}
                onClick={() => {
                  if (busy || !allowed[input.action]) return;
                  void perform({ pause, resume, stop }[input.action]({ environmentId, input }));
                }}
              >
                {m(verificationActionLabels[input.action])}
              </Button>
            ))
          : null}
        {parent ? (
          <Button
            size="sm"
            disabled={busy || !allowed.reverify || (!!selectTrack && !trackId)}
            onClick={() => {
              if (busy || !allowed.reverify || (!!selectTrack && !trackId)) return;
              const payload = { parentRunId: parent, ...(trackId ? { trackId } : {}) };
              const { key, commandId } = prepareVerificationCommandRetry(
                retryCommands.current,
                JSON.stringify(["reverify", environmentId, payload]),
                CommandId.make(randomUUID()),
              );
              void perform(reverify({ environmentId, input: { ...payload, commandId } }), key);
            }}
          >{gt`Rerun verification only`}</Button>
        ) : null}
        {threadId ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: { environmentId, threadId },
              })
            }
          >{gt`Open execution chat`}</Button>
        ) : null}
        {run && canRevoke && !revoked ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={async () => {
              if (busy || !canRevoke) return;
              setBusy(true);
              setError("");
              const response = await revoke({
                environmentId,
                input: {
                  projectId: run.projectId,
                  repoIdentitiesHash: run.repoIdentitiesHash,
                  digestVersion: run.digestVersion,
                  specHash: run.specHash,
                },
              });
              setBusy(false);
              if (response._tag === "Success") setRevoked(true);
              else setError(String(squashAtomCommandFailure(response)));
            }}
          >{gt`Revoke approval`}</Button>
        ) : null}
      </div>
      {run?.repoTracks?.map((track) => (
        <div key={track.repoKey} className="flex flex-wrap items-center gap-2">
          <strong className="break-all" data-privacy="project">
            {track.repoKey}
          </strong>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: { environmentId, threadId: track.threadId },
              })
            }
          >{gt`Open execution chat`}</Button>
        </div>
      ))}
      {accepted && run?.repoTracks ? (
        <div className="space-y-1">
          <Button
            size="sm"
            variant="outline"
            disabled={preflight.isPending || !canReadTrees}
            onClick={() => {
              if (!canReadTrees) return;
              if (checkTrees) preflight.refresh();
              else setCheckTrees(true);
            }}
          >{gt`Check branches before opening PRs`}</Button>
          {!preflight.isPending && (preflight.error || drift) ? (
            <p role="status" data-privacy="project" className="break-all">
              {preflight.error ||
                (drift?.length
                  ? gt`Branches or worktrees differ from accepted trees in ${{ repositories: drift.join(", ") }}`
                  : gt`All branch trees matched at the last check.`)}
            </p>
          ) : null}
        </div>
      ) : null}
      {revoked ? <p className="text-muted-foreground">{gt`Command approval revoked.`}</p> : null}
      {run?.baselineMetricValue !== undefined ? (
        <p className="break-words text-xs tabular-nums" data-privacy="message">
          {gt`Baseline ${{ baseline: run.baselineMetricValue }} · Best ${{ best: run.bestMetricValue ?? run.baselineMetricValue }}`}
        </p>
      ) : null}
      {tracks?.length ? (
        <div className="grid gap-2 sm:grid-cols-2">
          {tracks.map(({ track, attempt, seconds, selectable }) => (
            <section
              key={track.trackId}
              className="min-w-0 space-y-2 rounded-md border border-border p-3"
            >
              <p className="break-all font-medium" data-privacy="title">
                {track.label} · {track.modelSelection.model}
              </p>
              <p>
                {m(verificationStatus[track.status])}{" "}
                {seconds !== null ? gt`${{ seconds }} seconds` : null}
              </p>
              {track.status === "failed" && attempt?.decisionMessage ? (
                <p data-privacy="message" className="break-words text-muted-foreground">
                  {verificationDiagnosticLabel(attempt.decisionMessage, m)}
                </p>
              ) : null}
              {attempt?.changedPaths.map(({ repoKey, path }) => (
                <p
                  key={JSON.stringify([repoKey, path])}
                  data-privacy="project"
                  className="break-all"
                >
                  {repoKey}/{path}
                </p>
              ))}
              {attempt?.checks.map((check) => (
                <p key={check.checkId} data-privacy="message" className="break-all">
                  {check.checkId} · {m(verificationCheckStatus(check))} · {check.durationMs} ms
                </p>
              ))}
              {selectable && selectTrack ? (
                <Button
                  variant={trackId === track.trackId ? "default" : "outline"}
                  size="sm"
                  aria-pressed={trackId === track.trackId}
                  onClick={() => selectTrack(track.trackId)}
                >
                  {trackId === track.trackId
                    ? gt`Selected track ${{ label: track.label }}`
                    : gt`Select track ${{ label: track.label }}`}
                </Button>
              ) : null}
            </section>
          ))}
        </div>
      ) : null}
      {attempts.data?.attempts.map((attempt) => (
        <div key={attempt.id} className="space-y-1 border-l-2 border-border pl-3">
          <p className="font-medium">
            {gt`Attempt ${{ number: attempt.sequence }}`}{" "}
            {attempt.reasonCode ? m(verificationReason[attempt.reasonCode]) : null}
          </p>
          {run?.baselineMetricValue !== undefined && attempt.phase === "decided" ? (
            <p className="break-words text-xs tabular-nums" data-privacy="message">
              {attempt.metricValue == null
                ? gt`Metric unavailable`
                : gt`Metric ${{ value: attempt.metricValue }} · Baseline ${{ baseline: run.baselineMetricValue }}`}
              {attempt.kept === undefined ? null : <> · {attempt.kept ? gt`Kept` : gt`Reverted`}</>}
            </p>
          ) : null}
          {attempt.blindReview ? (
            <div className="space-y-1 break-words">
              <p className="font-medium">
                {attempt.blindReview.verdict === "pass"
                  ? gt`Blind review passed`
                  : gt`Blind review failed`}
              </p>
              <p data-privacy="message">{attempt.blindReview.summary}</p>
              {attempt.blindReview.findings.map((finding) => (
                <p key={JSON.stringify(finding)} data-privacy="message">
                  <strong>{finding.severity === "blocking" ? gt`Blocking` : gt`Warning`}</strong>
                  {finding.file ? (
                    <code className="break-all"> · {finding.file}</code>
                  ) : null} ·{" "}
                  {finding.message}
                </p>
              ))}
            </div>
          ) : null}
          {verificationRepositoryGroups(attempt, run?.frozenSpec).map((group) => (
            <div className="space-y-1 py-1" key={group.repoKey ?? ""}>
              <p className="break-all font-medium" data-privacy="project">
                {group.repoKey ?? gt`Combined root`}
                {group.snapshot ? (
                  <code className="ml-2 text-muted-foreground">
                    {group.snapshot.baselineTreeSha.slice(0, 8)} →{" "}
                    {group.snapshot.candidateTreeSha.slice(0, 8)}
                  </code>
                ) : null}
              </p>
              {group.checks.map((check) => {
                const log = verificationLogTarget(environmentId, attempt, check);
                return (
                  <div key={log.key}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span data-privacy="message" className="break-all">
                        {run?.frozenSpec.checks.find((c) => c.id === check.checkId)?.name ??
                          check.checkId}
                      </span>
                      <span
                        className={
                          check.passed
                            ? "text-success"
                            : check.skipped
                              ? "text-muted-foreground"
                              : "text-destructive"
                        }
                      >
                        {m(verificationCheckStatus(check))}
                      </span>
                    </div>
                    {!check.skipped ? <CheckLog target={log} tail={check.logTail} /> : null}
                  </div>
                );
              })}
              {group.violatedPaths.length ? (
                <p className="break-all text-destructive">
                  {gt`Protected paths changed`}{" "}
                  <span data-privacy="message">{group.violatedPaths.join(", ")}</span>
                </p>
              ) : null}
              {group.changedPaths.length ? (
                <details>
                  <summary className="cursor-pointer">
                    {gt`Changed paths`} ({group.changedPaths.length})
                  </summary>
                  <pre data-privacy="message" className="max-h-40 overflow-auto">
                    {group.changedPaths.join("\n")}
                  </pre>
                </details>
              ) : null}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

const logPageSize = 16384;

function restoreLogPosition(key: string) {
  try {
    const raw = window.sessionStorage.getItem(key);
    const offset = Number(raw);
    if (raw !== null && Number.isSafeInteger(offset) && offset >= 0) return [offset];
  } catch {
    // Session storage is optional in private windows.
  }
  return [];
}

function CheckLog({
  target,
  tail,
}: {
  target: ReturnType<typeof verificationLogTarget>;
  tail: string;
}) {
  const gt = useGT();
  const key = "t3:verification-log:" + target.key;
  const [offsets, setOffsets] = useState(() => restoreLogPosition(key));
  const open = offsets.length > 0;
  const first = offsets[0] ?? 0;
  const show = (pages: number[]) => {
    setOffsets(pages);
    try {
      // Persist only the cursor. Reloading a long log should fetch just the visible page.
      if (pages.length) window.sessionStorage.setItem(key, String(pages.at(-1)));
      else window.sessionStorage.removeItem(key);
    } catch {
      // The in-memory cursor still survives socket replacements.
    }
  };
  return (
    <div>
      <Button size="sm" variant="ghost" onClick={() => show(open ? [] : [0])}>
        {open ? gt`Hide log` : gt`Show log`}
      </Button>
      {open ? (
        <div className="space-y-1">
          {first > 0 ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => show([Math.max(0, first - logPageSize), ...offsets])}
            >{gt`Previous page`}</Button>
          ) : null}
          <div
            data-privacy="message"
            className="max-h-56 overflow-auto rounded-md bg-muted p-2 font-mono text-xs"
          >
            {offsets.map((offset, index) => (
              <CheckLogPage
                key={offset}
                target={target}
                offset={offset}
                limit={(offsets[index + 1] ?? offset + logPageSize) - offset}
                fallback={offset === 0 ? tail : ""}
                isLast={index === offsets.length - 1}
                onLoadMore={(next) => show([...offsets, next])}
              />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function CheckLogPage({
  target,
  offset,
  limit,
  fallback,
  isLast,
  onLoadMore,
}: {
  target: ReturnType<typeof verificationLogTarget>;
  offset: number;
  limit: number;
  fallback: string;
  isLast: boolean;
  onLoadMore: (next: number) => void;
}) {
  const gt = useGT();
  const log = useEnvironmentQuery(
    rpc.verificationLog({
      environmentId: target.environmentId,
      input: { ...target.input, offset, limit },
    }),
  );
  const next = log.data?.nextOffset;
  return (
    <>
      <span className="whitespace-pre-wrap break-all">
        {log.data?.text ?? log.error ?? fallback}
      </span>
      {log.error && !log.data ? (
        <Button size="sm" variant="outline" onClick={log.refresh}>{gt`Retry`}</Button>
      ) : null}
      {isLast && next != null && next > offset ? (
        <div className="pt-1">
          <Button
            size="sm"
            variant="outline"
            onClick={() => onLoadMore(next)}
          >{gt`Load more`}</Button>
        </div>
      ) : null}
    </>
  );
}
