import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  PullRequestDetailView,
  PullRequestRef,
  PullRequestReviewProgress,
  PullRequestReviewSaveResult,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { createContext, use, useEffect, useState } from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

export const IncrementalReviewContext =
  createContext<ReturnType<typeof useIncrementalReview>>(null);

interface ProgressState {
  key: string;
  progress: PullRequestReviewProgress | null;
  loading: boolean;
  saving: boolean;
  retry?: { sha: string; review: boolean } | undefined;
}

export function useIncrementalReview(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  detail: PullRequestDetailView | null,
  refreshToken: number,
  denied: boolean,
) {
  const enabled = useEnvironmentSettings(
    environmentId,
    (settings) => settings.incrementalPrReviewEnabled,
  );
  const registry = use(RegistryContext);
  const gt = useGT();
  const [refresh, setRefresh] = useState(0);
  const key =
    enabled && detail && !denied
      ? JSON.stringify([
          environmentId,
          reference.projectId,
          detail.provider,
          reference.host,
          reference.target,
          reference.repository,
          reference.number,
          reference.expectedAccountId,
          detail.viewer,
        ])
      : "";
  const available = !!key && detail?.capabilities.compareCommits === true;
  const [state, setState] = useState<ProgressState>({
    key,
    progress: null,
    loading: available,
    saving: false,
  });
  if (state.key !== key) {
    setState({ key, progress: null, loading: available, saving: false });
  }
  const refreshLabel = `incremental-review:${refreshToken}:${refresh}:${detail?.updatedAt ?? ""}`;
  const viewer = detail?.viewer;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read fresh, account-bound progress without persisting user data in the query cache
  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    void runAtomCommand(
      registry,
      pullRequestEnvironment.reviewProgress,
      {
        environmentId,
        input: reference,
      },
      { reportFailure: false, signal: controller.signal, label: refreshLabel },
    ).then((result) => {
      if (controller.signal.aborted) return;
      const progress =
        result._tag === "Success" &&
        (!viewer || viewer.toLowerCase() === result.value.viewer.toLowerCase())
          ? result.value
          : null;
      setState((previous) => {
        if (previous.key !== key) return previous;
        if (
          progress &&
          progress.accountId === previous.progress?.accountId &&
          progress.epoch === previous.progress.epoch &&
          previous.progress.revision > progress.revision
        )
          return previous;
        const keepRetry =
          progress &&
          progress.accountId === previous.progress?.accountId &&
          progress.epoch === previous.progress.epoch &&
          progress.revision === previous.progress.revision;
        return {
          ...previous,
          loading: false,
          progress,
          retry: keepRetry ? previous.retry : undefined,
        };
      });
    });
    return () => controller.abort();
  }, [registry, available, environmentId, reference, key, viewer, refreshLabel]);

  if (!enabled || !detail) return null;
  const progress = state.key === key ? state.progress : null;
  const accountRef =
    progress && detail.provider === "github"
      ? {
          ...reference,
          host: progress.host,
          expectedAccountId: progress.accountId,
        }
      : reference;
  const complete = (
    sha: string | undefined,
    result: PullRequestReviewSaveResult | undefined,
    review: boolean,
  ) => {
    if (!available) return;
    if (!sha || !progress || result === undefined || result === "unverified") {
      toastManager.add({
        type: "warning",
        title: gt`Could not verify the review target or account. Progress was not updated.`,
      });
      setRefresh((n) => n + 1);
      return;
    }
    if (result === "conflict") {
      toastManager.add({
        type: "warning",
        title: gt`Review progress changed elsewhere. Reloading the saved version.`,
      });
      setRefresh((n) => n + 1);
    }
    if (result === "failed") {
      toastManager.add({
        type: "warning",
        title: review
          ? gt`Review submitted. Progress could not be saved. Retry from the Code tab.`
          : gt`Progress could not be saved.`,
      });
    }
    setState((previous) =>
      previous.key === key &&
      previous.progress?.accountId === progress.accountId &&
      previous.progress.epoch === progress.epoch &&
      previous.progress.revision === progress.revision
        ? {
            ...previous,
            progress:
              result === "saved" ? { ...progress, sha, revision: progress.revision + 1 } : progress,
            retry: result === "failed" ? { sha, review } : undefined,
          }
        : previous,
    );
  };
  const mark = async (sha: string, retry = false) => {
    if (!progress || state.saving) return;
    const previous = progress.sha;
    if (!retry && previous && previous !== sha) {
      const index = (oid: string) => detail.commits.findIndex((commit) => commit.oid === oid);
      if (
        (index(previous) === -1 || index(sha) < index(previous)) &&
        !(await requestConfirmDialog(
          gt`Replace your saved review of ${{ previous }} with ${{ sha }}?`,
        ))
      )
        return;
    }
    setState((old) => (old.key === key ? { ...old, saving: true } : old));
    const result = await runAtomCommand(
      registry,
      pullRequestEnvironment.markReviewed,
      {
        environmentId,
        input: { ...accountRef, checkpoint: progress, sha },
      },
      { reportFailure: false },
    );
    setState((old) => (old.key === key ? { ...old, saving: false } : old));
    complete(
      sha,
      result._tag === "Success" ? result.value : "failed",
      retry && !!state.retry?.review,
    );
  };
  return {
    ...state,
    key,
    progress,
    accountRef,
    complete,
    mark,
    denied,
    reload: () => setRefresh((n) => n + 1),
    reviewInput: progress ? { ...accountRef, recordReview: progress } : {},
  };
}

export function ReviewProgressBar({
  sha,
  environmentId,
}: {
  sha: string | undefined;
  environmentId: EnvironmentId;
}) {
  const session = use(IncrementalReviewContext);
  const gt = useGT();
  const allowed = useAtomValue(pullRequestEnvironment.markReviewed.permissionAtom(environmentId));
  if (!session) return null;
  const { progress, saving, retry } = session;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/60 px-4 py-1 text-xs text-muted-foreground">
      {session.loading ? (
        gt`Checking review progress…`
      ) : !progress ? (
        <>
          {gt`Cannot verify a personal hosting account. Progress is unavailable.`}
          <Button size="xs" variant="ghost" onClick={session.reload}>{gt`Retry`}</Button>
        </>
      ) : (
        <>
          {progress.sha ? (
            <SharedTooltipTrigger render={<span className="font-mono" />} label={progress.sha}>
              {gt`Reviewed through ${{ sha: progress.sha.slice(0, 9) }}`}
            </SharedTooltipTrigger>
          ) : (
            gt`No review recorded yet`
          )}
          {sha && allowed ? (
            <SharedTooltipTrigger
              render={
                <Button
                  size="xs"
                  variant="outline"
                  disabled={saving || progress.sha === sha}
                  onClick={() => void session.mark(sha)}
                />
              }
              label={sha}
            >
              {gt`Mark reviewed through ${{ sha: sha.slice(0, 9) }}`}
            </SharedTooltipTrigger>
          ) : null}
          {retry && allowed ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={saving}
              onClick={() => void session.mark(retry.sha, true)}
            >
              {gt`Retry saving progress for ${{ sha: retry.sha.slice(0, 9) }}`}
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
}
