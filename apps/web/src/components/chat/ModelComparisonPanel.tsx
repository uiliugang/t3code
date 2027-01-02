import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthTerminalOperateScope,
  type ComparisonCandidate,
  type ComparisonCheck,
  type ComparisonFile,
  type ModelComparison,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { ArrowRight, GitCompareArrows } from "lucide-react";
import { useRef, useState } from "react";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { cn, randomUUID } from "~/lib/utils";
import { comparisonCounts, useModelComparison } from "~/state/modelComparison";
import { environmentUnreachableAtom } from "~/state/presentation";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";

const labels = {
  preparing: msg("Preparing"),
  running: msg("Running"),
  waiting: msg("Waiting for user"),
  completed: msg("Completed"),
  "startup-failed": msg("Failed to start"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
  uncertain: msg("Unconfirmed"),
  unavailable: msg("Unavailable"),
  passed: msg("Passed"),
  environment: msg("Environment error"),
  timeout: msg("Timed out"),
  unauthorized: msg("Permission denied"),
  unknown: msg("Unknown"),
};

function elapsed(ms: number | null) {
  if (ms === null || ms < 0) return "–";
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function CheckLog({ check, version }: { check: ComparisonCheck; version?: string | null }) {
  const gt = useGT();
  const resolve = useMessages();
  return (
    <details className="mt-1">
      <summary className="cursor-pointer break-words">
        <span className={cn("font-medium", check.status === "failed" && "text-destructive")}>
          {resolve(labels[check.status])}
        </span>
        {" · "}
        <code>{check.command}</code>
        {check.durationMs !== null ? ` · ${elapsed(check.durationMs)}` : null}
        {check.version && (
          <span className="text-muted-foreground"> · {check.version.slice(0, 10)}</span>
        )}
        {check.version && check.version !== version && (
          <span className="text-warning"> · {gt`Outdated`}</span>
        )}
      </summary>
      <pre className="mt-1 max-h-60 overflow-auto rounded-md bg-muted p-2 whitespace-pre-wrap">
        {check.log || gt`No log available`}
      </pre>
    </details>
  );
}

function FileChanges({ files }: { files: ReadonlyArray<ComparisonFile> | null }) {
  const gt = useGT();
  if (!files) return <p className="text-muted-foreground">{gt`Worktree or changes unavailable`}</p>;
  if (!files.length) return <p className="text-muted-foreground">{gt`No changes`}</p>;
  const groups = Map.groupBy(files, (file) => file.repository);
  return [...groups].map(([repository, changes]) => {
    const added = changes.filter((change) => change.kind === "A").length;
    const removed = changes.filter((change) => change.kind === "D").length;
    const modified = changes.length - added - removed;
    return (
      <section key={repository} className="mt-2">
        <p className="break-all text-muted-foreground">{repository}</p>
        <p className="mb-1 font-medium">{gt`${{ added }} added · ${{ modified }} modified · ${{ removed }} deleted`}</p>
        {changes.map((file) => (
          <details key={file.path} className="py-1">
            <summary className="cursor-pointer break-all">
              <code>
                {file.kind} {file.path}
              </code>{" "}
              {file.added === null ? (
                gt`Binary`
              ) : (
                <span className="text-muted-foreground">
                  +{file.added} −{file.removed}
                </span>
              )}
              {file.truncated && <span className="text-warning"> · {gt`Truncated`}</span>}
            </summary>
            <pre className="mt-1 max-h-96 overflow-auto rounded-md bg-muted p-2">{file.patch}</pre>
          </details>
        ))}
      </section>
    );
  });
}

function CandidateDetails({
  candidate,
  threadRef,
  canReadFiles,
}: {
  candidate: ComparisonCandidate;
  threadRef: ScopedThreadRef;
  canReadFiles: boolean;
}) {
  const navigate = useNavigate();
  const gt = useGT();
  const target = scopeThreadRef(threadRef.environmentId, candidate.threadId);
  return (
    <section className="flex flex-col gap-3 border-t border-border/60 px-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="min-w-0 flex-1 font-medium break-words">
          {candidate.title ?? candidate.selection.model}
        </h3>
        {(candidate.title !== null || candidate.status === "uncertain") &&
          candidate.status !== "unavailable" && (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(target),
                })
              }
            >
              {candidate.status === "uncertain" ? gt`Open thread` : gt`Continue this thread`}{" "}
              <ArrowRight />
            </Button>
          )}
      </div>
      {candidate.reason && <p className="text-destructive">{candidate.reason}</p>}
      {candidate.status === "uncertain" && (
        <p className="text-warning">{gt`Check the thread before retrying. Another run may incur duplicate charges.`}</p>
      )}
      {!canReadFiles ? (
        <p>{gt`File access is required to view evidence and reviews.`}</p>
      ) : (
        <>
          <div className="text-muted-foreground">
            <p className="break-all">{candidate.worktree ?? gt`Worktree unavailable`}</p>
            <p>
              {gt`Version`} · {candidate.version?.slice(0, 12) ?? "–"}
            </p>
            <p>
              {gt`Main agent tokens`} · {candidate.usage ?? "–"}
            </p>
            <p>
              {gt`Estimated cost`} · {candidate.estimate ?? gt`Cannot estimate`}
            </p>
          </div>
          <p className="max-h-60 overflow-auto whitespace-pre-wrap">
            {candidate.summary || gt`No result yet`}
          </p>
          <div>
            <h4 className="font-medium">{gt`Candidate tests`}</h4>
            {!candidate.tests.length && (
              <p className="text-muted-foreground">{gt`No recorded test commands`}</p>
            )}
            {candidate.tests.map((test) => (
              <CheckLog key={test.requestId} check={test} />
            ))}
          </div>
          <div>
            <h4 className="font-medium">{gt`Common verification`}</h4>
            {candidate.verification ? (
              <CheckLog check={candidate.verification} version={candidate.version} />
            ) : (
              gt`Not run`
            )}
          </div>
          <div>
            <h4 className="font-medium">{gt`Files since baseline`}</h4>
            <FileChanges files={candidate.files} />
          </div>
        </>
      )}
    </section>
  );
}

function ComparisonActions({
  batch,
  threadRef,
  refresh,
  offline,
}: {
  batch: ModelComparison;
  threadRef: ScopedThreadRef;
  refresh: () => void;
  offline: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { environmentId } = threadRef;
  const settings = useEnvironmentSettings(environmentId);
  const defaultReviewer =
    settings.reviewGuideModelSelection ?? settings.textGenerationModelSelection;
  const reviewers = [
    defaultReviewer,
    settings.textGenerationModelSelection,
    ...batch.candidates.map((candidate) => candidate.selection),
  ].filter(
    (model, index, models) =>
      models.findIndex(
        (other) => model.instanceId === other.instanceId && model.model === other.model,
      ) === index,
  );
  const [chosenReviewer, setChosenReviewer] = useState<string | null>(null);
  const reviewModel =
    reviewers.find((model) => JSON.stringify([model.instanceId, model.model]) === chosenReviewer) ??
    defaultReviewer;
  const reviewRate = batch.reviewRates?.[reviewModel.model];
  const canAct = useAtomValue(threadEnvironment.actOnModelComparison.permissionAtom(environmentId));
  const canRun = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const act = useAtomCommand(threadEnvironment.actOnModelComparison, { reportFailure: false });
  const [dialog, setDialog] = useState<"verify" | "review" | null>(null);
  const [command, setCommand] = useState("");
  const [targets, setTargets] = useState<ThreadId[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const eligible = batch.candidates.filter(
    (candidate) => candidate.version && candidate.worktree && candidate.status === "completed",
  );
  const { review } = batch;
  const confirm = async () => {
    if (!dialog || lock.current || !canAct || offline) return;
    lock.current = true;
    setPending(true);
    setError(null);
    const requestId = randomUUID();
    const result = await act({
      environmentId,
      input:
        dialog === "verify"
          ? { type: "verify", threadId: batch.id, requestId, command: command.trim(), targets }
          : { type: "review", threadId: batch.id, requestId, model: reviewModel },
    });
    lock.current = false;
    setPending(false);
    if (result._tag === "Failure")
      setError(thrownErrorMessage(squashAtomCommandFailure(result), resolve) ?? gt`Request failed`);
    else setDialog(null);
    refresh();
  };
  return (
    <section className="flex flex-col gap-2 border-t border-border/60 px-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h3 className="font-medium">{gt`Independent review`}</h3>
        <span className="text-muted-foreground">
          {review ? resolve(labels[review.status]) : gt`Not reviewed`}
        </span>
      </div>
      {review && (
        <div>
          <p className="text-muted-foreground">
            {review.model.instanceId} · {review.model.model} · {elapsed(review.durationMs)}
          </p>
          {review.usage && (
            <p className="text-muted-foreground">
              {gt`Tokens`} · {review.usage}
            </p>
          )}
          <p className="text-muted-foreground">
            {gt`Estimated cost`} · {review.estimate ?? gt`Cannot estimate`}
            {!review.estimate && review.rate && <> · {review.rate}</>}
          </p>
          <p className="text-muted-foreground">
            {gt`Version`} · {review.version.slice(0, 12)}
            {review.version !== batch.version && (
              <span className="text-warning"> · {gt`Outdated`}</span>
            )}
          </p>
          {review.report && <p className="mt-2 whitespace-pre-wrap">{review.report}</p>}
        </div>
      )}
      {!canAct ? (
        <p>{gt`Read-only access`}</p>
      ) : dialog === null ? (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={offline || !canRun || !eligible.length}
            onClick={() => {
              setTargets(eligible.map((candidate) => candidate.threadId));
              setDialog("verify");
              setError(null);
            }}
          >
            {gt`Common verification`}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={offline || review?.status === "running" || !eligible.length}
            onClick={() => {
              setDialog("review");
              setError(null);
            }}
          >
            {gt`Start independent review`}
          </Button>
          {!canRun && <p>{gt`Terminal permission is required for verification.`}</p>}
        </div>
      ) : (
        <div className="flex flex-col gap-2 rounded-lg border p-3">
          {dialog === "verify" ? (
            <>
              <p>{gt`Run this shell command in each selected worktree with terminal access.`}</p>
              {eligible.map((candidate) => (
                <label key={candidate.threadId} className="flex items-center gap-2">
                  <Checkbox
                    checked={targets.includes(candidate.threadId)}
                    onCheckedChange={(checked) =>
                      setTargets((current) =>
                        checked
                          ? [...current, candidate.threadId]
                          : current.filter((id) => id !== candidate.threadId),
                      )
                    }
                  />
                  <span>
                    {candidate.selection.instanceId} · {candidate.selection.model}
                  </span>
                </label>
              ))}
              <Input
                aria-label={gt`Verification command`}
                placeholder={gt`Enter a test command`}
                value={command}
                onChange={(event) => setCommand(event.target.value)}
              />
            </>
          ) : (
            <>
              <div className="flex flex-wrap gap-1">
                {reviewers.map((model) => {
                  const key = JSON.stringify([model.instanceId, model.model]);
                  return (
                    <Button
                      key={key}
                      size="sm"
                      variant={model === reviewModel ? "default" : "outline"}
                      aria-pressed={model === reviewModel}
                      disabled={pending}
                      onClick={() => setChosenReviewer(key)}
                    >
                      {model.instanceId} · {model.model}
                    </Button>
                  );
                })}
              </div>
              <p>{gt`Send the task, baselines, candidate summaries, diffs and test logs to a separate read-only reviewer. The cost cannot be estimated.`}</p>
              {reviewRate && (
                <p>
                  {reviewModel.model} · {reviewRate}
                </p>
              )}
            </>
          )}
          {error && <p className="text-destructive">{error}</p>}
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={
                offline ||
                pending ||
                (dialog === "verify" && (!canRun || !targets.length || !command.trim()))
              }
              onClick={() => void confirm()}
            >{gt`Confirm`}</Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => setDialog(null)}
            >{gt`Cancel`}</Button>
          </div>
        </div>
      )}
    </section>
  );
}

export default function ModelComparisonPanel({
  threadRef,
  comparisonId,
}: {
  threadRef: ScopedThreadRef;
  comparisonId: ThreadId;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const {
    data: batch,
    error,
    refresh,
    dataUpdatedAt,
    enabled,
    canReadFiles,
    isPending,
  } = useModelComparison(scopeThreadRef(threadRef.environmentId, comparisonId), true);
  const offline = useAtomValue(environmentUnreachableAtom(threadRef.environmentId));
  const [selected, setSelected] = useState<ThreadId>(threadRef.threadId);
  if (!enabled)
    return <p className="p-3 text-xs">{gt`Comparison is disabled or access was revoked.`}</p>;
  if (!batch)
    return (
      <p className="p-3 text-xs">
        {error ?? (isPending ? gt`Preparing` : gt`Comparison unavailable`)}
      </p>
    );
  const { ended, total, issues } = comparisonCounts(batch);
  const active =
    batch.candidates.find((candidate) => candidate.threadId === selected) ?? batch.candidates[0];
  return (
    <div className="h-full overflow-y-auto text-xs leading-relaxed wrap-anywhere">
      <header className="space-y-2 px-3 py-3">
        <h2 className="flex items-center gap-2 text-sm font-medium">
          <GitCompareArrows className="size-4" />
          {gt`Solution comparison`}
        </h2>
        <p className="max-h-40 overflow-auto whitespace-pre-wrap">{batch.task}</p>
        <div className="text-muted-foreground">
          <p>
            {gt`Baseline`} · {batch.branch}
          </p>
          {batch.baselines.map((base) => (
            <p key={base.path}>
              <code>{base.commit.slice(0, 12)}</code> {base.path}
            </p>
          ))}
        </div>
        <p className="font-medium">{gt`${{ ended }} of ${{ total }} finished · ${{ issues }} issues`}</p>
        {(offline || error) && (
          <p className="text-warning">{gt`Disconnected. Results may be outdated.`}</p>
        )}
      </header>
      <div className="mx-2 mb-3 space-y-1">
        {batch.candidates.map((candidate) => (
          <button
            key={candidate.threadId}
            type="button"
            aria-pressed={candidate === active}
            className={cn(
              "block w-full rounded-md border px-2.5 py-2 text-left hover:bg-accent",
              candidate === active ? "border-primary/50 bg-accent" : "border-border/60",
            )}
            onClick={() => setSelected(candidate.threadId)}
          >
            <span className="flex items-center justify-between gap-2">
              <span className="font-medium">{candidate.selection.model}</span>
              {threadRef.threadId === candidate.threadId && (
                <span className="text-primary">{gt`Current thread`}</span>
              )}
            </span>
            <span className="flex flex-wrap gap-x-2 text-muted-foreground">
              <span className="mr-auto">{candidate.selection.instanceId}</span>
              <span>{resolve(labels[candidate.status])}</span>
              <span className="tabular-nums">
                {elapsed(
                  candidate.startedAt === null
                    ? null
                    : (candidate.endedAt ?? dataUpdatedAt) - candidate.startedAt,
                )}
              </span>
            </span>
          </button>
        ))}
      </div>
      {canReadFiles && (
        <ComparisonActions
          batch={batch}
          threadRef={threadRef}
          refresh={refresh}
          offline={offline || !!error}
        />
      )}
      {active && (
        <CandidateDetails
          key={active.threadId}
          candidate={active}
          threadRef={threadRef}
          canReadFiles={canReadFiles}
        />
      )}
    </div>
  );
}
