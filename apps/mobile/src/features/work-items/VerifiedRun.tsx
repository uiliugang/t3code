import { useAtomValue } from "@effect/atom-react";
import {
  CommandId,
  type EnvironmentId,
  type ThreadId,
  type WorkItemVerificationSummary,
  type VerificationAttemptId,
  type VerificationCheckResult,
} from "@t3tools/contracts";
import {
  verificationBadge,
  verificationProgress,
  verificationActions,
  verificationActionLabels,
  verificationReason,
  verificationCheckStatus,
  verificationRepositoryGroups,
} from "@t3tools/client-runtime/work-item";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { uuidv4 } from "../../lib/uuid";
import { serverEnvironment as rpc } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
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
  openThread,
}: {
  environmentId: EnvironmentId;
  summary: WorkItemVerificationSummary;
  parent: WorkItemVerificationSummary["runId"] | undefined;
  openThread: (id: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const target = { environmentId, input: { runId: summary.runId } };
  const live = useEnvironmentQuery(rpc.verificationRun(target));
  const run = live.data?.run;
  const attempts = useEnvironmentQuery(run ? rpc.verificationAttempts(target) : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pause = useAtomCommand(rpc.verificationPause);
  const resume = useAtomCommand(rpc.verificationResume);
  const stop = useAtomCommand(rpc.verificationCancel);
  const reverify = useAtomCommand(rpc.verificationReverify);
  const allowed = useAtomValue(rpc.verificationPermissions(environmentId));
  const perform = async (request: ReturnType<typeof pause>) => {
    setBusy(true);
    const response = await request;
    setBusy(false);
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
        <Text className="text-xs text-foreground-muted">{run.pauseMessage}</Text>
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
                onPress={() =>
                  void perform({ pause, resume, stop }[input.action]({ environmentId, input }))
                }
              />
            ))
          : null}
        {parent ? (
          <Button
            tone="primary"
            label={gt`Rerun verification only`}
            disabled={busy || !allowed.reverify}
            onPress={() =>
              void perform(
                reverify({
                  environmentId,
                  input: { commandId: CommandId.make(uuidv4()), parentRunId: parent },
                }),
              )
            }
          />
        ) : null}
        {threadId ? (
          <Button label={gt`Open execution chat`} onPress={() => openThread(threadId)} />
        ) : null}
      </View>
      {summary.repoCount > 1 ? (
        <Text className="text-xs text-foreground-muted">{gt`${{ count: summary.repoCount }} repositories · baseline → candidate`}</Text>
      ) : null}
      {attempts.data?.attempts.map((attempt) => (
        <View key={attempt.id} className="gap-2 border-l-2 border-border-subtle pl-3">
          <Text className="text-sm font-t3-semibold text-foreground">
            {gt`Attempt ${{ number: attempt.sequence }}`}
            {attempt.reasonCode ? ` · ${m(verificationReason[attempt.reasonCode])}` : ""}
          </Text>
          {verificationRepositoryGroups(attempt, run?.frozenSpec).map((group) => (
            <View className="gap-1" key={group.repoKey ?? ""}>
              <Text selectable className="text-xs font-t3-medium text-foreground">
                {group.repoKey ?? gt`Combined root`}
                {group.snapshot
                  ? ` · ${group.snapshot.baselineTreeSha.slice(0, 8)} → ${group.snapshot.candidateTreeSha.slice(0, 8)}`
                  : ""}
              </Text>
              {group.checks.map((check) => (
                <View key={check.checkId} className="gap-2">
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
                  {!check.skipped ? (
                    <LogTail environmentId={environmentId} attemptId={attempt.id} check={check} />
                  ) : null}
                </View>
              ))}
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
  environmentId,
  attemptId,
  check,
}: {
  environmentId: EnvironmentId;
  attemptId: VerificationAttemptId;
  check: VerificationCheckResult;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const log = useEnvironmentQuery(
    open && !check.logTail
      ? rpc.verificationLog({
          environmentId,
          input: { attemptId, checkId: check.checkId, limit: 4096 },
        })
      : null,
  );
  return (
    <View className="gap-2">
      <View className="self-start">
        <Button label={open ? gt`Hide log` : gt`Show log tail`} onPress={() => setOpen(!open)} />
      </View>
      {open ? (
        <View className="rounded-xl bg-subtle p-3">
          <Text selectable className="font-mono text-xs text-foreground">
            {check.logTail || log.data?.text || log.error}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
