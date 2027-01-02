import { useAtomValue } from "@effect/atom-react";
import {
  AuthFilesystemReadScope,
  CommandId,
  type EnvironmentId,
  type ThreadId,
  type WorkItemVerificationSummary,
} from "@t3tools/contracts";
import {
  verificationBadge,
  verificationStatus,
  verificationTrackDetails,
  verificationProgress,
  verificationActions,
  verificationActionLabels,
  verificationDiagnosticLabel,
  verificationReason,
  verificationCheckStatus,
  verificationRepositoryGroups,
  verificationLogTarget,
  prepareVerificationCommandRetry,
} from "@t3tools/client-runtime/work-item";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { uuidv4 } from "../../lib/uuid";
import { serverEnvironment as rpc } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../../components/ui/Button";
import { AppText as Text } from "../../components/ui/AppText";

const BADGE_SURFACE = {
  success: "bg-adaptive-emerald-500-a12-a16",
  warning: "bg-warning",
  error: "bg-danger",
  info: "bg-subtle",
} as const;

const BADGE_TEXT = {
  success: "text-adaptive-emerald-700-300",
  warning: "text-warning-foreground",
  error: "text-danger-foreground",
  info: "text-foreground-muted",
} as const;

export function VerifiedRun({
  environmentId,
  summary,
  parent,
  accepted,
  trackId,
  selectTrack,
  openThread,
}: {
  environmentId: EnvironmentId;
  summary: WorkItemVerificationSummary;
  accepted: boolean;
  trackId: string | undefined;
  selectTrack: ((id: string) => void) | undefined;
  parent: WorkItemVerificationSummary["runId"] | undefined;
  openThread: (id: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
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
  const retryCommands = useRef(new Map<string, CommandId>());
  const pause = useAtomCommand(rpc.verificationPause);
  const resume = useAtomCommand(rpc.verificationResume);
  const stop = useAtomCommand(rpc.verificationCancel);
  const reverify = useAtomCommand(rpc.verificationReverify);
  const allowed = useAtomValue(rpc.verificationPermissions(environmentId));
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
    <View className="gap-3">
      <View className="flex-row flex-wrap items-center gap-2">
        <View className={`rounded-md px-2 py-0.5 ${BADGE_SURFACE[badge.variant]}`}>
          <Text className={`text-xs font-t3-semibold ${BADGE_TEXT[badge.variant]}`}>
            {m(badge.label)}
          </Text>
        </View>
        <Text className="text-sm font-t3-medium text-foreground tabular-nums">
          {attemptCount} / {summary.maxAttempts}
        </Text>
        {reason ? (
          <Text className="text-xs text-foreground-muted">{m(verificationReason[reason])}</Text>
        ) : null}
      </View>
      {run?.pauseMessage ? (
        <Text className="text-xs text-foreground-muted">
          {verificationDiagnosticLabel(run.pauseMessage, m)}
        </Text>
      ) : null}
      {stale ? (
        <Text className="text-xs font-t3-medium text-danger-foreground">
          {m(verificationReason[stale])}
        </Text>
      ) : null}
      {error || live.error || attempts.error ? (
        <Text className="text-xs font-t3-medium text-danger-foreground">
          {error || live.error || attempts.error}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-3">
        {run
          ? verificationActions(run).map((input) => (
              <Button
                key={input.action}
                label={m(verificationActionLabels[input.action])}
                disabled={busy || !allowed[input.action]}
                onPress={() => {
                  if (busy || !allowed[input.action]) return;
                  void perform({ pause, resume, stop }[input.action]({ environmentId, input }));
                }}
              />
            ))
          : null}
        {parent ? (
          <Button
            tone="primary"
            label={gt`Rerun verification only`}
            disabled={busy || !allowed.reverify || (!!selectTrack && !trackId)}
            onPress={() => {
              if (busy || !allowed.reverify || (!!selectTrack && !trackId)) return;
              const payload = { parentRunId: parent, ...(trackId ? { trackId } : {}) };
              const { key, commandId } = prepareVerificationCommandRetry(
                retryCommands.current,
                JSON.stringify(["reverify", environmentId, payload]),
                CommandId.make(uuidv4()),
              );
              void perform(reverify({ environmentId, input: { ...payload, commandId } }), key);
            }}
          />
        ) : null}
        {threadId ? (
          <Button label={gt`Open execution chat`} onPress={() => openThread(threadId)} />
        ) : null}
      </View>
      {run?.repoTracks?.map((track) => (
        <View key={track.repoKey} className="flex-row flex-wrap items-center gap-2">
          <Text className="text-sm font-t3-medium text-foreground">{track.repoKey}</Text>
          <Button label={gt`Open execution chat`} onPress={() => openThread(track.threadId)} />
        </View>
      ))}
      {accepted && run?.repoTracks ? (
        <View className="gap-1">
          <Button
            label={gt`Check branches before opening PRs`}
            disabled={preflight.isPending || !canReadTrees}
            onPress={() => {
              if (!canReadTrees) return;
              if (checkTrees) preflight.refresh();
              else setCheckTrees(true);
            }}
          />
          {!preflight.isPending && (preflight.error || drift) ? (
            <Text selectable className="text-xs text-foreground-muted">
              {preflight.error ||
                (drift?.length
                  ? gt`Branches or worktrees differ from accepted trees in ${{ repositories: drift.join(", ") }}`
                  : gt`All branch trees matched at the last check.`)}
            </Text>
          ) : null}
        </View>
      ) : null}
      {summary.repoCount > 1 ? (
        <Text className="text-xs text-foreground-muted">{gt`${{ count: summary.repoCount }} repositories · baseline → candidate`}</Text>
      ) : null}
      {run?.baselineMetricValue !== undefined ? (
        <Text className="text-xs text-foreground">
          {gt`Baseline ${{ baseline: run.baselineMetricValue }} · Best ${{ best: run.bestMetricValue ?? run.baselineMetricValue }}`}
        </Text>
      ) : null}
      {tracks?.map(({ track, attempt, seconds, selectable }) => (
        <View key={track.trackId} className="gap-1 rounded-md bg-subtle p-3">
          <Text selectable className="font-t3-semibold text-foreground">
            {track.label} · {track.modelSelection.model}
          </Text>
          <Text>
            {m(verificationStatus[track.status])}{" "}
            {seconds !== null ? gt`${{ seconds }} seconds` : null}
          </Text>
          {track.status === "failed" && attempt?.decisionMessage ? (
            <Text className="text-xs text-foreground-muted">
              {verificationDiagnosticLabel(attempt.decisionMessage, m)}
            </Text>
          ) : null}
          {attempt?.changedPaths.map(({ repoKey, path }) => (
            <Text selectable key={JSON.stringify([repoKey, path])}>
              {repoKey}/{path}
            </Text>
          ))}
          {attempt?.checks.map((check) => (
            <Text key={check.checkId}>
              {check.checkId} · {m(verificationCheckStatus(check))} · {check.durationMs} ms
            </Text>
          ))}
          {selectable && selectTrack ? (
            <Button
              tone={trackId === track.trackId ? "primary" : "secondary"}
              onPress={() => selectTrack(track.trackId)}
              label={
                trackId === track.trackId
                  ? gt`Selected track ${{ label: track.label }}`
                  : gt`Select track ${{ label: track.label }}`
              }
            />
          ) : null}
        </View>
      ))}
      {attempts.data?.attempts.map((attempt) => (
        <View key={attempt.id} className="gap-2 border-l-2 border-border-subtle pl-3">
          <Text className="text-sm font-t3-semibold text-foreground">
            {gt`Attempt ${{ number: attempt.sequence }}`}
            {attempt.reasonCode ? ` · ${m(verificationReason[attempt.reasonCode])}` : ""}
          </Text>
          {run?.baselineMetricValue !== undefined && attempt.phase === "decided" ? (
            <Text className="text-xs text-foreground">
              {attempt.metricValue == null
                ? gt`Metric unavailable`
                : gt`Metric ${{ value: attempt.metricValue }} · Baseline ${{ baseline: run.baselineMetricValue }}`}
              {attempt.kept === undefined ? null : <> · {attempt.kept ? gt`Kept` : gt`Reverted`}</>}
            </Text>
          ) : null}
          {attempt.blindReview ? (
            <View className="gap-1">
              <Text className="text-xs font-t3-semibold text-foreground">
                {attempt.blindReview.verdict === "pass"
                  ? gt`Blind review passed`
                  : gt`Blind review failed`}
              </Text>
              <Text selectable className="text-xs text-foreground">
                {attempt.blindReview.summary}
              </Text>
              {attempt.blindReview.findings.map((finding) => (
                <Text key={JSON.stringify(finding)} selectable className="text-xs text-foreground">
                  {finding.severity === "blocking" ? gt`Blocking` : gt`Warning`}
                  {finding.file ? ` · ${finding.file}` : ""} · {finding.message}
                </Text>
              ))}
            </View>
          ) : null}
          {verificationRepositoryGroups(attempt, run?.frozenSpec).map((group) => (
            <View className="gap-1" key={group.repoKey ?? ""}>
              <Text selectable className="text-xs font-t3-medium text-foreground">
                {group.repoKey ?? gt`Combined root`}
                {group.snapshot
                  ? ` · ${group.snapshot.baselineTreeSha.slice(0, 8)} → ${group.snapshot.candidateTreeSha.slice(0, 8)}`
                  : ""}
              </Text>
              {group.checks.map((check) => {
                const log = verificationLogTarget(environmentId, attempt, check);
                return (
                  <View key={log.key} className="gap-2">
                    <Text className="text-xs text-foreground-muted">
                      {run?.frozenSpec.checks.find((c) => c.id === check.checkId)?.name ??
                        check.checkId}{" "}
                      ·{" "}
                      <Text
                        className={
                          check.passed
                            ? "text-xs font-t3-medium text-adaptive-emerald-700-300"
                            : check.skipped
                              ? "text-xs text-foreground-muted"
                              : "text-xs font-t3-medium text-danger-foreground"
                        }
                      >
                        {m(verificationCheckStatus(check))}
                      </Text>
                    </Text>
                    {!check.skipped ? <LogTail target={log} tail={check.logTail} /> : null}
                  </View>
                );
              })}
              {group.violatedPaths.length ? (
                <Text selectable className="text-xs font-t3-medium text-danger-foreground">
                  {gt`Protected paths changed`} · {group.violatedPaths.join(", ")}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

function LogTail({
  target,
  tail,
}: {
  target: ReturnType<typeof verificationLogTarget>;
  tail: string;
}) {
  const gt = useGT();
  const [pages, setPages] = useState<number[] | null>(null);
  const offset = pages?.at(-1);
  const log = useEnvironmentQuery(
    offset !== undefined
      ? rpc.verificationLog({
          environmentId: target.environmentId,
          input: { ...target.input, offset, limit: 4096 },
        })
      : null,
  );
  const next = log.data?.nextOffset;
  return (
    <View className="gap-2">
      <View className="self-start">
        <Button
          label={pages ? gt`Hide log` : gt`Show log tail`}
          onPress={() => setPages(pages ? null : tail ? [] : [0])}
        />
      </View>
      {pages ? (
        <View className="gap-2 rounded-xl bg-subtle p-3">
          {offset !== 0 ? (
            <Button
              label={gt`Load earlier`}
              onPress={() => setPages(offset === undefined ? [0] : pages.slice(0, -1))}
            />
          ) : null}
          <Text selectable className="font-mono text-xs text-foreground">
            {offset === undefined ? tail : (log.data?.text ?? log.error)}
          </Text>
          {log.error && !log.data ? <Button label={gt`Retry`} onPress={log.refresh} /> : null}
          {next != null && offset !== undefined && next > offset ? (
            <Button label={gt`Load more`} onPress={() => setPages([...pages, next])} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
